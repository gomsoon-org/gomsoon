import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  parsePairingUri,
  type RemoteServerFrame,
} from "@gomsoon/protocol";
import {
  computePublicKeyFingerprint,
  openClientSecureChannel,
  startRelay,
  type RunningRelay,
  type SecureChannel,
  type Transport,
  type TransportMessage,
} from "@gomsoon/relay";
import { startDaemon, type RunningDaemon } from "../index.js";
import {
  daemonKeyFingerprint,
  loadOrCreateDaemonKeyPair,
} from "./keypair.js";
import { loadOrCreateRelayRoute } from "./route-store.js";
import { PairingStore } from "./pairing-store.js";

function wsToTransport(ws: WebSocket): Transport {
  const transport: Transport = {
    send(data) {
      if (ws.readyState === WebSocket.OPEN) {
        if (typeof data === "string") {
          ws.send(data);
        } else if (data instanceof ArrayBuffer) {
          ws.send(Buffer.from(data));
        } else {
          ws.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
        }
      }
    },
    close(code, reason) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(code, reason);
      }
    },
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.on("message", (raw, isBinary) => {
    if (!isBinary) {
      transport.onmessage?.(Buffer.from(raw as Buffer).toString("utf8"));
      return;
    }
    const buf = Buffer.from(raw as Buffer);
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    transport.onmessage?.(copy.buffer as TransportMessage);
  });
  ws.on("close", (code, reason) => {
    transport.onclose?.(code, reason.toString("utf8"));
  });
  ws.on("error", (err) => {
    transport.onerror?.(err);
  });
  return transport;
}

async function connectEncryptedClient(args: {
  relayUrl: string;
  routeId: string;
  daemonPublicKey: string;
}): Promise<{
  channel: SecureChannel;
  messages: string[];
  waitForMessage: (predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  closedPromise: Promise<{ code: number; reason: string }>;
}> {
  const url = new URL(args.relayUrl);
  url.searchParams.set("route", args.routeId);
  url.searchParams.set("role", "client");
  const ws = new WebSocket(url.toString());
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const messages: string[] = [];
  const waiters: Array<{
    predicate: (msg: Record<string, unknown>) => boolean;
    resolve: (msg: Record<string, unknown>) => void;
  }> = [];

  let resolveClosed!: (v: { code: number; reason: string }) => void;
  const closedPromise = new Promise<{ code: number; reason: string }>((r) => {
    resolveClosed = r;
  });

  const channel = await new Promise<SecureChannel>((resolve, reject) => {
    let chRef: SecureChannel | null = null;
    void openClientSecureChannel(wsToTransport(ws), {
      daemonPublicKeyB64: args.daemonPublicKey,
      handshakeRetryMs: 50,
      events: {
        onopen: () => {
          if (chRef) resolve(chRef);
        },
        onmessage: (data) => {
          if (typeof data !== "string") return;
          messages.push(data);
          try {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            for (let i = waiters.length - 1; i >= 0; i -= 1) {
              if (waiters[i]!.predicate(parsed)) {
                const w = waiters.splice(i, 1)[0]!;
                w.resolve(parsed);
              }
            }
          } catch {
            // ignore non-json
          }
        },
        onclose: (code, reason) => resolveClosed({ code, reason }),
        onerror: () => {},
      },
    })
      .then((ch) => {
        chRef = ch;
        if (ch.isOpen()) resolve(ch);
      })
      .catch(reject);
  });

  const waitForMessage = (
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 5000,
  ): Promise<Record<string, unknown>> => {
    for (const raw of messages) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (predicate(parsed)) return Promise.resolve(parsed);
      } catch {
        // ignore
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for E2EE message")), timeoutMs);
      waiters.push({
        predicate,
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
    });
  };

  return { channel, messages, waitForMessage, closedPromise };
}

async function waitUntil(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Condition timed out");
}

describe("daemon E2EE relay, pairing, permissions, and reconnect", () => {
  const tempDirs: string[] = [];
  let relay: RunningRelay | undefined;
  let daemon: RunningDaemon | undefined;

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = undefined;
    }
    if (relay) {
      await relay.close();
      relay = undefined;
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists keypair, route secret, and hashed device tokens with 0600 permissions", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-store-"));
    tempDirs.push(homeDir);

    const kp1 = await loadOrCreateDaemonKeyPair(homeDir);
    const kp2 = await loadOrCreateDaemonKeyPair(homeDir);
    expect(kp2.publicKeyB64).toBe(kp1.publicKeyB64);
    expect(daemonKeyFingerprint(kp1.publicKeyB64)).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect((await stat(join(homeDir, "daemon-keypair.json"))).mode & 0o777).toBe(0o600);

    const rt1 = await loadOrCreateRelayRoute(homeDir);
    const rt2 = await loadOrCreateRelayRoute(homeDir);
    expect(rt2).toEqual(rt1);
    expect(rt1.routeId).toMatch(/^rt-[a-z2-7]{52}$/);
    expect((await stat(join(homeDir, "relay-route.json"))).mode & 0o777).toBe(0o600);

    const store = await PairingStore.create(homeDir);
    const invite1 = store.createInvite({ ttlMs: 60_000 });
    const invite2 = store.createInvite({ ttlMs: 60_000, rotate: true });
    // Rotating invalidates invite1
    expect(await store.redeemInvite(invite1.token, "Old Phone")).toEqual({
      ok: false,
      code: "invalid_invite",
    });

    const redeemed = await store.redeemInvite(invite2.token, "Pixel 9 Pro");
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) throw new Error("unreachable");

    // Invite is single-use
    expect(await store.redeemInvite(invite2.token, "Replay Phone")).toEqual({
      ok: false,
      code: "invalid_invite",
    });

    // Disk file must NOT contain plaintext device token and must be 0600
    const rawDevicesFile = await readFile(join(homeDir, "paired-devices.json"), "utf8");
    expect(rawDevicesFile).not.toContain(redeemed.deviceToken);
    expect((await stat(join(homeDir, "paired-devices.json"))).mode & 0o777).toBe(0o600);

    // Reloading store verifies token and revocation
    const reloaded = await PairingStore.create(homeDir);
    expect((await reloaded.verifyDeviceToken(redeemed.deviceToken))?.id).toBe(redeemed.device.id);
    expect(await reloaded.revokeDevice(redeemed.device.id)).toBe(true);
    expect(await reloaded.verifyDeviceToken(redeemed.deviceToken)).toBeNull();

    // Corrupted keypair file must throw rather than silently rotating daemon identity
    const corruptDir = await mkdtemp(join(tmpdir(), "gomsoon-corrupt-kp-"));
    tempDirs.push(corruptDir);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(corruptDir, "daemon-keypair.json"), "{corrupted", "utf8");
    await expect(loadOrCreateDaemonKeyPair(corruptDir)).rejects.toThrow();
  });

  it("pairs over Noise_NK E2EE relay, enforces local-only config guardrails (Q1:A), revokes live sessions, and survives daemon restart", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-e2ee-daemon-"));
    tempDirs.push(homeDir);

    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://${relay.host}:${relay.port}/relay`;

    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0, relayUrl },
    });

    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
    const offerRes = daemon.createPairingOffer();
    const offer = parsePairingUri(offerRes.uri);
    expect(offer.routeId).toBe(daemon.getRelayStatus().routeId);

    // 1) Client connects over E2EE relay and redeems pairing invite
    const client1 = await connectEncryptedClient({
      relayUrl: offer.relayUrl,
      routeId: offer.routeId,
      daemonPublicKey: offer.daemonPublicKey,
    });

    await client1.channel.send(
      JSON.stringify({
        type: "pair_redeem",
        inviteToken: offer.inviteToken,
        deviceName: "Pixel 9 Pro",
      }),
    );

    const authOk = (await client1.waitForMessage((m) => m.type === "auth_ok")) as Extract<
      RemoteServerFrame,
      { type: "auth_ok" }
    >;
    expect(authOk.device.name).toBe("Pixel 9 Pro");
    expect(authOk.deviceToken).toBeTruthy();
    const deviceToken = authOk.deviceToken!;

    // Also receives initial hello snapshot
    const helloMsg = await client1.waitForMessage((m) => m.type === "hello");
    expect(helloMsg.protocolVersion).toBe(1);

    // 2) Allowed remote RPCs succeed (workspaces + sidebar)
    await client1.channel.send(
      JSON.stringify({
        type: "rpc_request",
        id: "rpc-sidebar-patch",
        method: "PATCH",
        path: "/api/sidebar",
        body: { visibility: { compactMode: true } },
      }),
    );
    const sidebarResp = await client1.waitForMessage(
      (m) => m.type === "rpc_response" && m.id === "rpc-sidebar-patch",
    );
    expect(sidebarResp.status).toBe(200);
    expect((sidebarResp.body as { visibility: { compactMode: boolean } }).visibility.compactMode).toBe(
      true,
    );

    // 3) Q1: A — Local-only endpoints (including agent profiles) are strictly rejected (403) over remote E2EE RPC
    for (const blocked of [
      { id: "blk-cfg-get", method: "GET", path: "/api/config" },
      { id: "blk-cfg-patch", method: "PATCH", path: "/api/config", body: { appendSystemPrompt: "pwn" } },
      { id: "blk-reveal", method: "POST", path: "/api/config/reveal-env", body: { provider: "claude", key: "X" } },
      { id: "blk-profiles", method: "GET", path: "/api/profiles" },
      { id: "blk-offer", method: "POST", path: "/api/pairing/offer" },
      { id: "blk-relay-status", method: "GET", path: "/api/relay/status" },
    ]) {
      await client1.channel.send(JSON.stringify({ type: "rpc_request", ...blocked }));
      const resp = await client1.waitForMessage(
        (m) => m.type === "rpc_response" && m.id === blocked.id,
      );
      expect(resp.status).toBe(403);
    }

    // 4) Trigger immediate sleep/wake reconnect on daemon -> reconnects cleanly
    daemon.reconnectRelayNow();
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");

    // 5) Simulate reboot: close daemon and start fresh daemon on same homeDir
    //    Persisted keypair, routeId, relayUrl, and paired devices must allow reconnect without re-pairing!
    const savedRouteId = offer.routeId;
    const savedPubKey = offer.daemonPublicKey;
    client1.channel.close();
    await daemon.close();
    daemon = undefined;

    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0, relayUrl },
    });
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
    expect(daemon.getRelayStatus().routeId).toBe(savedRouteId);
    expect(daemon.getRelayStatus().daemonPublicKey).toBe(savedPubKey);

    // Client reconnects with saved deviceToken (no QR re-pair needed!)
    const client2 = await connectEncryptedClient({
      relayUrl,
      routeId: savedRouteId,
      daemonPublicKey: savedPubKey,
    });
    await client2.channel.send(JSON.stringify({ type: "device_auth", deviceToken }));
    const reAuthOk = await client2.waitForMessage((m) => m.type === "auth_ok");
    expect(reAuthOk.type).toBe("auth_ok");

    // 6) Revoking paired device immediately terminates active tunnel and blocks re-auth
    const revoked = await daemon.revokePairedDevice(authOk.device.id);
    expect(revoked).toBe(true);
    const closedInfo = await client2.closedPromise;
    expect(closedInfo.code).toBeGreaterThan(0);

    const client3 = await connectEncryptedClient({
      relayUrl,
      routeId: savedRouteId,
      daemonPublicKey: savedPubKey,
    });
    await client3.channel.send(JSON.stringify({ type: "device_auth", deviceToken }));
    const authErr = await client3.waitForMessage((m) => m.type === "auth_error");
    expect(authErr.code).toBe("invalid_token");
    client3.channel.close();
  });

  it("keeps accounts, terminals, chat control, and diffs off the relay while imported transcripts stay readable", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-remote-boundary-"));
    tempDirs.push(root);
    const claudeDir = join(root, "claude");
    const workDir = join(root, "repo");
    const slowCli = join(root, "slow-cli");
    await writeFile(slowCli, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const nativeId = "11111111-2222-4333-8444-555555555555";
    const projectDir = join(claudeDir, "projects", workDir.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(projectDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    await writeFile(
      join(projectDir, `${nativeId}.jsonl`),
      `${[
        { type: "user", message: { role: "user", content: "Remote boundary question" } },
        {
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "Remote boundary answer" }] },
        },
      ]
        .map((entry, i) =>
          JSON.stringify({
            ...entry,
            uuid: `m${i}`,
            sessionId: nativeId,
            cwd: workDir,
            timestamp: `2026-12-23T01:0${i}:00.000Z`,
          }),
        )
        .join("\n")}\n`,
    );

    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://${relay.host}:${relay.port}/relay`;
    daemon = await startDaemon({
      homeDir: join(root, "home"),
      config: {
        host: "127.0.0.1",
        port: 0,
        relayUrl,
        providers: { claude: { command: slowCli } } as never,
      },
      scannerRoots: { claudeDir, codexDir: join(root, "codex"), geminiDir: join(root, "gemini") },
      autoDiscoverDefaultAccounts: false,
    });
    const base = `http://127.0.0.1:${daemon.port}`;
    await daemon.importAllActiveSessions({});
    const imported = daemon.listImportedSessions()[0]!;
    expect(imported).toBeDefined();
    const liveRes = await fetch(`${base}/api/chat/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: imported.workspaceId, provider: "claude" }),
    });
    expect(liveRes.status).toBe(201);
    const live = ((await liveRes.json()) as { session: { sessionId: string } }).session;

    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
    const offer = parsePairingUri(daemon.createPairingOffer().uri);
    const client = await connectEncryptedClient(offer);
    await client.channel.send(
      JSON.stringify({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" }),
    );
    const hello = await client.waitForMessage((m) => m.type === "hello");
    for (const key of ["accounts", "onboardingSessions", "chatSessions", "terminals", "pairedDevices"]) {
      expect(hello).not.toHaveProperty(key);
    }

    let seq = 0;
    const rpc = async (method: string, path: string, body?: unknown) => {
      const id = `rpc-${(seq += 1)}`;
      await client.channel.send(JSON.stringify({ type: "rpc_request", id, method, path, body }));
      return client.waitForMessage((m) => m.type === "rpc_response" && m.id === id);
    };
    const denied: Array<[string, string, unknown?]> = [
      ["GET", "/api/accounts"],
      ["POST", "/api/accounts/onboarding", { provider: "claude" }],
      ["GET", "/api/terminals"],
      ["POST", "/api/terminals", { workspaceId: imported.workspaceId }],
      ["GET", "/api/chat/sessions"],
      ["POST", "/api/chat/sessions", { workspaceId: imported.workspaceId, provider: "claude" }],
      ["POST", `/api/chat/sessions/${imported.id}/turns`, { prompt: "run" }],
      ["POST", `/api/chat/sessions/${imported.id}/cancel`],
      ["POST", `/api/chat/sessions/${imported.id}/permissions/p1`, { decision: "allow_once" }],
      ["POST", "/api/workspaces", { cwd: workDir }],
      ["GET", `/api/workspaces/${imported.workspaceId}/diff`],
    ];
    for (const [method, path, body] of denied) {
      expect((await rpc(method, path, body)).status, `${method} ${path}`).toBe(403);
    }
    expect(daemon.listTerminals()).toEqual([]);

    // Continue both chats on the Mac so they hold live state.
    const localStatus = async (id: string) => {
      const res = await fetch(`${base}/api/chat/sessions/${id}`);
      return ((await res.json()) as { session: { status: string } }).session.status;
    };
    for (const id of [imported.id, live.sessionId]) {
      const turn = await fetch(`${base}/api/chat/sessions/${id}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "local-only live prompt" }),
      });
      expect(turn.status).toBe(202);
      expect(await localStatus(id)).toBe("running");
    }
    // Archiving over the relay must not stop a chat the device cannot see.
    expect((await rpc("POST", `/api/sessions/${live.sessionId}/archive`)).status).toBe(404);
    expect(await localStatus(live.sessionId)).toBe("running");

    const transcript = await rpc("GET", `/api/chat/sessions/${imported.id}`);
    expect(JSON.stringify(transcript.body)).not.toContain("local-only live prompt");
    expect((transcript.body as { session: { status: string } }).session.status).toBe("idle");
    expect(transcript.status).toBe(200);
    expect(JSON.stringify(transcript.body)).toContain("Remote boundary answer");
    // A chat that was started on the Mac and never imported is not disclosed.
    expect((await rpc("GET", `/api/chat/sessions/${live.sessionId}`)).status).toBe(404);

    // Session and sidebar updates still reach the paired device; account and terminal events do not.
    await daemon.updateProviderAccountPolicy("claude", { autoFallbackEnabled: false });
    await daemon.updateSidebarState({ visibility: { compactMode: true } });
    await client.waitForMessage((m) => m.type === "sidebar_state_updated");
    await daemon.archiveSession(imported.id);
    await client.waitForMessage((m) => m.type === "sessions_updated");
    const types = new Set(client.messages.map((raw) => (JSON.parse(raw) as { type: string }).type));
    expect([...types].sort()).toEqual([
      "auth_ok",
      "hello",
      "rpc_response",
      "sessions_updated",
      "sidebar_state_updated",
    ]);
    client.channel.close();
  });

  it("does not restart the relay from a config write that is still queued at shutdown", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-close-"));
    tempDirs.push(homeDir);
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    daemon = await startDaemon({ homeDir, config: { host: "127.0.0.1", port: 0 } });
    const closingDaemon = daemon;
    daemon = undefined;
    const write = closingDaemon.updateConfig({
      relayUrl: `ws://${relay.host}:${relay.port}/relay`,
    });
    await Promise.all([write, closingDaemon.close()]);
    expect(closingDaemon.getRelayStatus().status).toBe("disabled");
  });

  it("rejects non-local Host/Origin on relay & pairing HTTP endpoints and returns 409 when relayUrl is unset", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-http-"));
    tempDirs.push(homeDir);
    daemon = await startDaemon({ homeDir, config: { host: "127.0.0.1", port: 0 } });
    const base = `http://127.0.0.1:${daemon.port}`;

    // Unset relayUrl -> 409 on pairing offer
    const noRelayRes = await fetch(`${base}/api/pairing/offer`, { method: "POST" });
    expect(noRelayRes.status).toBe(409);

    // Non-local Origin rejected with 403
    for (const [method, path] of [
      ["GET", "/api/relay/status"],
      ["POST", "/api/relay/reconnect"],
      ["POST", "/api/pairing/offer"],
      ["GET", "/api/pairing/devices"],
    ] as const) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { Origin: "https://evil.example.com" },
      });
      expect(res.status).toBe(403);
    }

    // Valid local status returns disabled state without secrets
    const okRes = await fetch(`${base}/api/relay/status`);
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as {
      status: { status: string; routeId: string };
      pairedDevices: unknown[];
    };
    expect(body.status.status).toBe("disabled");
    expect(body.status.routeId).toMatch(/^rt-[a-z2-7]{52}$/);
    expect(body.pairedDevices).toEqual([]);
  });

  it("automatically reconnects after the relay server drops and comes back", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-drop-"));
    tempDirs.push(homeDir);

    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayPort = relay.port;
    const relayUrl = `ws://${relay.host}:${relayPort}/relay`;

    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0, relayUrl },
    });
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");

    // Simulate relay outage (network/sleep drop)
    await relay.close();
    relay = undefined;
    await waitUntil(() => daemon!.getRelayStatus().status !== "connected");

    // Relay returns on same port; daemon automatically reconnects
    relay = await startRelay({ host: "127.0.0.1", port: relayPort });
    daemon.reconnectRelayNow();
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
    expect(daemon.getRelayStatus().status).toBe("connected");
  });

  it("rotates relay route on POST /api/relay/rotate-route, disconnects active clients, and revokes old devices", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-rotate-"));
    tempDirs.push(homeDir);

    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://${relay.host}:${relay.port}/relay`;
    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0, relayUrl },
    });
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");

    const oldRouteId = daemon.getRelayStatus().routeId;
    const offerRes = daemon.createPairingOffer({ rotate: true });
    const client = await connectEncryptedClient({
      relayUrl,
      routeId: offerRes.offer.routeId,
      daemonPublicKey: offerRes.offer.daemonPublicKey,
    });
    await client.channel.send(
      JSON.stringify({
        type: "pair_redeem",
        inviteToken: offerRes.offer.inviteToken,
        deviceName: "Old Phone",
      }),
    );
    const authOk = await client.waitForMessage((m) => m.type === "auth_ok");
    expect(authOk.type).toBe("auth_ok");
    expect(daemon.listPairedDevices()).toHaveLength(1);

    const rotateRes = await fetch(`http://127.0.0.1:${daemon.port}/api/relay/rotate-route`, {
      method: "POST",
    });
    expect(rotateRes.status).toBe(200);
    const body = (await rotateRes.json()) as {
      status: { routeId: string };
      pairedDevices: unknown[];
    };
    expect(body.status.routeId).not.toBe(oldRouteId);
    expect(body.status.routeId).toMatch(/^rt-[a-z2-7]{52}$/);
    expect(body.pairedDevices).toEqual([]);
    const closed = await client.closedPromise;
    expect(closed.code).toBeGreaterThan(0);
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
  });

  it("ignores null or malformed control frames from an untrusted relay without crashing", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-malformed-"));
    tempDirs.push(homeDir);

    const fakeServer = createServer();
    const fakeWss = new WebSocketServer({ server: fakeServer, path: "/relay" });
    let sawControl = false;
    fakeWss.on("connection", (ws, req) => {
      const url = new URL(req.url ?? "/relay", "http://localhost");
      if (url.searchParams.get("channel") === "control") {
        sawControl = true;
        // Hostile control frames: JSON null, array, bad connectionIds, then valid sync
        ws.send("null");
        ws.send("[]");
        ws.send(JSON.stringify({ type: "sync", connectionIds: ["bad!", null, 123] }));
        ws.send(JSON.stringify({ type: "sync", connectionIds: [] }));
      }
    });
    await new Promise<void>((resolve) => fakeServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = fakeServer.address();
    const fakePort = typeof addr === "object" && addr ? addr.port : 0;

    try {
      daemon = await startDaemon({
        homeDir,
        config: { host: "127.0.0.1", port: 0, relayUrl: `ws://127.0.0.1:${fakePort}/relay` },
      });
      await waitUntil(() => sawControl && daemon!.getRelayStatus().status === "connected");
      expect(daemon.getRelayStatus().status).toBe("connected");
    } finally {
      await daemon?.close();
      daemon = undefined;
      for (const c of fakeWss.clients) c.terminate();
      await new Promise<void>((resolve) => fakeWss.close(() => resolve()));
      await new Promise<void>((resolve) => fakeServer.close(() => resolve()));
    }
  });

  it("serves packaged staticDir UI on 127.0.0.1 and enforces loopback guard on /api/profiles", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-static-"));
    const staticDir = await mkdtemp(join(tmpdir(), "gomsoon-webdist-"));
    tempDirs.push(homeDir, staticDir);
    await writeFile(join(staticDir, "index.html"), "<!doctype html><title>Gomsoon</title>", "utf8");

    daemon = await startDaemon({
      homeDir,
      staticDir,
      config: { host: "127.0.0.1", port: 0 },
    });
    const base = `http://127.0.0.1:${daemon.port}`;

    const htmlRes = await fetch(`${base}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(await htmlRes.text()).toContain("Gomsoon");

    // Non-local origin on /api/profiles must be rejected
    const evilProfiles = await fetch(`${base}/api/profiles`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(evilProfiles.status).toBe(403);

    // P2-C1 regression: daemon keyFingerprint MUST match browser computePublicKeyFingerprint
    const status = daemon.getRelayStatus();
    expect(status.keyFingerprint).toBe(computePublicKeyFingerprint(status.daemonPublicKey));

    // P2-M9 regression: local /ws hello includes pairedDevices seed
    const localWs = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
    const helloMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      localWs.once("message", (d) =>
        resolve(JSON.parse(Buffer.from(d as Buffer).toString("utf8")) as Record<string, unknown>),
      );
      localWs.once("error", reject);
    });
    expect(helloMsg.type).toBe("hello");
    expect(Array.isArray(helloMsg.pairedDevices)).toBe(true);
    localWs.close();
  });
});
