import { piFixture } from "../chat/pi-fixture.js";
import { type CatalogStatus, ProviderConfigSchema } from "@gomsoon/protocol";
import { museFixture } from "../chat/muse-fixture.js";
import { mistralVibeFixture } from "../chat/mistral-vibe-fixture.js";
import { copilotFixture } from "../chat/copilot-fixture.js";
import { installOmp } from "../chat/omp-fixture.js";
import { installHoplite } from "../chat/hoplite-fixture.js";
import { fxFixture } from "../chat/fx-fixture.js";
import { opencodeFixture } from "../chat/opencode-fixture.js";
import { cursorFixture, registeredFixture } from "../chat/registered-fixture.js";
import { execFileSync } from "node:child_process";
import { createDecipheriv, randomBytes } from "node:crypto";
import { symlink, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  ATTACHMENT_CHUNK_BYTES,
  parsePairingUri,
  type RemoteServerFrame,
} from "@gomsoon/protocol";
import {
  computePublicKeyFingerprint,
  openClientSecureChannel,
  startRelay,
  type PushMessage,
  type RunningRelay,
  type SecureChannel,
  type Transport,
  type TransportMessage,
} from "@gomsoon/relay";
import { startDaemon, type RunningDaemon } from "../index.js";
import { createMemorySecretStore } from "../providers/custom-secrets.js";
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

  it.each(["muse", "pi"])("runs %s from a paired phone and resumes on desktop", async provider => {
    const model = provider === "pi" ? "local/test-model" : "test-model";
    const root = await mkdtemp(join(tmpdir(), "gomsoon-native-"));
    tempDirs.push(root);
    const script = join(root, provider + ".mjs");
    await writeFile(script, provider === "pi" ? piFixture : museFixture);
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://${relay.host}:${relay.port}/relay`;
    const start = async () => {
      daemon = await startDaemon({
        homeDir: join(root, "home"),
        config: { host: "127.0.0.1", port: 0, relayUrl,
          providers: { [provider]: ProviderConfigSchema.parse({ command: [process.execPath, script] }) } },
        autoDiscoverDefaultAccounts: false,
      });
    const offer = parsePairingUri(daemon.createPairingOffer().uri);
      await waitUntil(() => daemon!.getRelayStatus().status === "connected");
      return offer;
    };
    const offer = await start();
    let client = await connectEncryptedClient(offer);
    const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
    await send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
    const { deviceToken } = await client.waitForMessage(m => m.type === "auth_ok");
    let seq = 0;
    const rpc = async (method: string, path: string, body?: unknown) => {
      const id = String(++seq);
      await send({ type: "rpc_request", id, method, path, body });
      return client.waitForMessage(m => m.type === "rpc_response" && m.id === id);
    };
    expect((await rpc("GET", "/api/providers/" + provider + "/models")).body).toMatchObject({
      available: true, models: provider === "pi" ? [{id:model}, {id:"local/second"}] : [{ id: model }],
    });
    const project = join(root, "project");
    await mkdir(project);
    await writeFile(join(project,"draft"),"before");
    const work = await rpc("POST", "/api/workspaces", { cwd: project });
    const workspaceId = (work.body as { workspace: { id: string } }).workspace.id;
    const made = await rpc("POST", "/api/chat/sessions", { workspaceId, provider, model });
    const sessionId = (made.body as { session: { sessionId: string } }).session.sessionId;
    const path = "/api/chat/sessions/" + sessionId;
    const turn = async (prompt: string, decision?: string) => {
      const sent = await rpc("POST", path + "/turns", { prompt });
      const { turnId } = sent.body as { turnId: string };
      if (decision) {
        const msg = await client.waitForMessage(m => m.type === "chat_permission_requested" &&
          (m.permission as { turnId: string }).turnId === turnId);
        expect(msg.permission).toMatchObject({ command: "echo hi" });
        const id = (msg.permission as { id: string }).id;
        expect((await rpc("POST", path + "/permissions/" + id, { decision })).status).toBe(200);
      }
      if (prompt === "hang") {
        await client.waitForMessage(m => m.type === "chat_turn_delta" && m.turnId === turnId);
        expect((await rpc("POST", path + "/cancel", { turnId })).body).toEqual({ cancelled: true });
      }
      const done = await client.waitForMessage(m => m.type === "chat_turn_finished" && m.turnId === turnId);
      expect(done.status).toBe(["fail", "unsafe"].includes(prompt) ? "error" : prompt === "hang" ? "cancelled" : "completed");
    };
    await turn("first");
    const state = (await rpc("GET", path)).body as { session: { messages: { id: string }[] } };
    const messageId = state.session.messages[1]!.id;
    const preview = (await rpc("POST", path + "/fork-preview", { messageId })).body;
    expect(preview).toMatchObject({ kind: "copy", bytes: 6 });
    const request = { messageId, preview, requestId: crypto.randomUUID() };
    const fork = await rpc("POST", path + "/fork", request);
    expect(fork.status).toBe(201);
    const child = (fork.body as { session: { sessionId: string; cwd: string } }).session;
    expect(child.cwd).not.toBe(project);
    expect(await readFile(join(child.cwd,"draft"),"utf8")).toBe("before");
    client.channel.close();
    await daemon!.close();
    await start();
    client = await connectEncryptedClient(offer);
    await send({ type: "device_auth", deviceToken });
    await client.waitForMessage(m => m.type === "auth_ok");
    await writeFile(join(project, "draft"), "later changes");
    expect((await rpc("POST", path + "/fork-preview", request)).body).toEqual(preview);
    expect((await rpc("POST", path + "/fork", request)).body).toMatchObject({ session: {sessionId:child.sessionId} });
    const forkPath = "/api/chat/sessions/" + child.sessionId;
    expect((await rpc("GET",forkPath)).body).toMatchObject({ session: { forkedFrom: { sessionId, messageId } } });
    const resumed = await rpc("POST", forkPath + "/turns", { prompt: "continue fork" });
    const completed = await client.waitForMessage(m => m.type === "chat_turn_finished" &&
      m.turnId === (resumed.body as {turnId:string}).turnId);
    expect(completed.status).toBe("completed");
    if (provider === "pi") {
      expect((await rpc("PATCH", path, { model: "local/second", reasoningEffort: "high" })).status).toBe(200);
    }
    await turn("again");
    await turn("permission", "deny");
    await turn("permission", "allow_once");
    expect(JSON.stringify((await rpc("GET", path)).body)).toContain("fixture-tool");
    if (provider === "muse") await turn("unsafe");
    await turn("fail");
    await turn("hang");
    const local = async (route: string, body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${daemon!.port}/api/chat/sessions${route}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      expect(response.ok).toBe(true);
      return response.json();
    };
    const created = await local("", { workspaceId, provider, model });
    const localPath = "/" + created.session.sessionId;
    for (const prompt of ["desktop", "follow-up", "hang"]) {
      const change = provider === "pi" && prompt === "follow-up" ? { model: "local/second", reasoningEffort: "high" } : {};
      const { turnId } = await local(localPath + "/turns", { prompt, ...change });
      const streamed = await client.waitForMessage(m => m.type === "chat_turn_delta" && m.turnId === turnId);
      expect(streamed.delta).toBe((prompt === "desktop" ? "new " : "resumed ") + prompt);
      if (prompt === "hang") expect(await local(localPath + "/cancel", { turnId })).toEqual({ cancelled: true });
      const done = await client.waitForMessage(m => m.type === "chat_turn_finished" && m.turnId === turnId);
      expect(done.status).toBe(prompt === "hang" ? "cancelled" : "completed");
    }
    const desktop = await fetch(`http://127.0.0.1:${daemon!.port}${path}`);
    const history = await desktop.text();
    for (const text of ["new first", "resumed again", "decision no", "decision yes"]) expect(history).toContain(text);
    if (provider === "muse") expect(await readFile(script + ".closed", "utf8")).toEqual(await readFile(script + ".opened", "utf8"));
    client.channel.close();
  }, 20000);

  it("runs Mistral Vibe over ACP from a paired phone and desktop and preserves history across reconnect", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-vibe-"));
    tempDirs.push(root);
    const script = join(root, "vibe-acp.mjs");
    await writeFile(script, mistralVibeFixture);
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://${relay.host}:${relay.port}/relay`;
    const start = async () => {
      daemon = await startDaemon({
        homeDir: join(root, "home"),
        config: {
          host: "127.0.0.1",
          port: 0,
          relayUrl,
          providers: {
            "mistral-vibe": ProviderConfigSchema.parse({ command: [process.execPath, script] }),
          },
        },
        autoDiscoverDefaultAccounts: false,
      });
      const offer = parsePairingUri(daemon.createPairingOffer().uri);
      await waitUntil(() => daemon!.getRelayStatus().status === "connected");
      return offer;
    };
    const offer = await start();
    let client = await connectEncryptedClient(offer);
    const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
    await send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
    const { deviceToken } = await client.waitForMessage((m) => m.type === "auth_ok");
    let seq = 0;
    const rpc = async (method: string, path: string, body?: unknown) => {
      const id = String(++seq);
      await send({ type: "rpc_request", id, method, path, body });
      return client.waitForMessage((m) => m.type === "rpc_response" && m.id === id);
    };

    const modelsRes = await rpc("GET", "/api/providers/mistral-vibe/models");
    expect(modelsRes.body).toMatchObject({
      available: true,
      displayName: "Mistral Vibe",
      accessModes: ["ask"],
      models: [
        expect.objectContaining({ id: "devstral-2", supportsReasoningEffort: false }),
        expect.objectContaining({ id: "mistral-large-latest", supportsReasoningEffort: false }),
      ],
    });

    const work = await rpc("POST", "/api/workspaces", { cwd: root });
    const workspaceId = (work.body as { workspace: { id: string } }).workspace.id;
    const made = await rpc("POST", "/api/chat/sessions", {
      workspaceId,
      provider: "mistral-vibe",
      model: "devstral-2",
    });
    const sessionId = (made.body as { session: { sessionId: string } }).session.sessionId;
    const path = "/api/chat/sessions/" + sessionId;

    const turn = async (prompt: string, decision?: string) => {
      const sent = await rpc("POST", path + "/turns", { prompt });
      const { turnId } = sent.body as { turnId: string };
      if (decision) {
        const msg = await client.waitForMessage(
          (m) =>
            m.type === "chat_permission_requested" &&
            (m.permission as { turnId: string }).turnId === turnId,
        );
        expect(msg.permission).toMatchObject({ command: "echo hi" });
        const id = (msg.permission as { id: string }).id;
        expect((await rpc("POST", path + "/permissions/" + id, { decision })).status).toBe(200);
      }
      if (prompt === "hang") {
        await client.waitForMessage((m) => m.type === "chat_turn_delta" && m.turnId === turnId);
        expect((await rpc("POST", path + "/cancel", { turnId })).body).toEqual({ cancelled: true });
      }
      const done = await client.waitForMessage(
        (m) => m.type === "chat_turn_finished" && m.turnId === turnId,
      );
      expect(done.status).toBe(
        ["fail", "unconfigured"].includes(prompt)
          ? "error"
          : prompt === "hang"
            ? "cancelled"
            : "completed",
      );
      if (prompt === "unconfigured") {
        expect(done.error).toContain("vibe --setup");
      }
    };

    await turn("first");
    client.channel.close();
    await daemon!.close();
    await start();
    client = await connectEncryptedClient(offer);
    await send({ type: "device_auth", deviceToken });
    await client.waitForMessage((m) => m.type === "auth_ok");

    await turn("again");
    await turn("permission", "deny");
    await turn("permission", "allow_once");
    expect(JSON.stringify((await rpc("GET", path)).body)).toContain("bash");
    await turn("unconfigured");
    await turn("fail");
    await turn("hang");

    // Desktop chat flow: start, stream, follow-up, and stop active turn.
    const local = async (route: string, body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${daemon!.port}/api/chat/sessions${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.ok).toBe(true);
      return response.json();
    };
    const created = await local("", {
      workspaceId,
      provider: "mistral-vibe",
      model: "devstral-2",
    });
    const localPath = "/" + created.session.sessionId;
    for (const prompt of ["desktop", "follow-up", "hang"]) {
      const { turnId } = await local(localPath + "/turns", { prompt });
      const streamed = await client.waitForMessage(
        (m) => m.type === "chat_turn_delta" && m.turnId === turnId,
      );
      expect(streamed.delta).toBe((prompt === "desktop" ? "new " : "resumed ") + prompt);
      if (prompt === "hang") {
        expect(await local(localPath + "/cancel", { turnId })).toEqual({ cancelled: true });
      }
      const done = await client.waitForMessage(
        (m) => m.type === "chat_turn_finished" && m.turnId === turnId,
      );
      expect(done.status).toBe(prompt === "hang" ? "cancelled" : "completed");
    }

    const desktop = await fetch(`http://127.0.0.1:${daemon!.port}${path}`);
    const history = await desktop.text();
    for (const text of ["new first", "resumed again", "decision no", "decision yes"]) {
      expect(history).toContain(text);
    }
    client.channel.close();
  }, 20000);

  it("runs GitHub Copilot over ACP on paired mobile and desktop and preserves history after reconnect", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-copilot-relay-"));
    tempDirs.push(root);
    const script = join(root, "copilot.mjs");
    await writeFile(script, copilotFixture);
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://${relay.host}:${relay.port}/relay`;
    const start = async () => {
      daemon = await startDaemon({
        homeDir: join(root, "home"),
        config: {
          host: "127.0.0.1",
          port: 0,
          relayUrl,
          providers: { copilot: ProviderConfigSchema.parse({ command: [process.execPath, script] }) },
        },
        autoDiscoverDefaultAccounts: false,
      });
      const offer = parsePairingUri(daemon.createPairingOffer().uri);
      await waitUntil(() => daemon!.getRelayStatus().status === "connected");
      return offer;
    };
    const offer = await start();
    let client = await connectEncryptedClient(offer);
    const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
    await send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
    const { deviceToken } = await client.waitForMessage((m) => m.type === "auth_ok");
    let seq = 0;
    const rpc = async (method: string, path: string, body?: unknown) => {
      const id = String(++seq);
      await send({ type: "rpc_request", id, method, path, body });
      return client.waitForMessage((m) => m.type === "rpc_response" && m.id === id);
    };

    expect((await rpc("GET", "/api/providers/copilot/models")).body).toMatchObject({
      available: true,
      displayName: "GitHub Copilot",
      accessModes: ["auto", "ask", "plan"],
      models: expect.arrayContaining([expect.objectContaining({ id: "gpt-5" })]),
    });

    const work = await rpc("POST", "/api/workspaces", { cwd: root });
    const workspaceId = (work.body as { workspace: { id: string } }).workspace.id;
    const made = await rpc("POST", "/api/chat/sessions", {
      workspaceId,
      provider: "copilot",
      model: "gpt-5",
      mode: "ask",
    });
    const sessionId = (made.body as { session: { sessionId: string } }).session.sessionId;
    const path = "/api/chat/sessions/" + sessionId;

    const mobileTurn = async (prompt: string, decision?: "allow_once" | "deny") => {
      const sent = await rpc("POST", path + "/turns", { prompt });
      const { turnId } = sent.body as { turnId: string };
      if (decision) {
        const msg = await client.waitForMessage(
          (m) =>
            m.type === "chat_permission_requested" &&
            (m.permission as { turnId: string }).turnId === turnId,
        );
        const permId = (msg.permission as { id: string }).id;
        await rpc("POST", `${path}/permissions/${permId}`, { decision });
      }
      if (prompt === "hang") {
        await client.waitForMessage((m) => m.type === "chat_turn_delta" && m.turnId === turnId);
        expect((await rpc("POST", path + "/cancel", { turnId })).body).toEqual({ cancelled: true });
      }
      const done = await client.waitForMessage(
        (m) => m.type === "chat_turn_finished" && m.turnId === turnId,
      );
      expect(done.status).toBe(prompt === "hang" ? "cancelled" : "completed");
    };

    await mobileTurn("first");
    client.channel.close();
    await daemon!.close();
    await start();
    client = await connectEncryptedClient(offer);
    await send({ type: "device_auth", deviceToken });
    await client.waitForMessage((m) => m.type === "auth_ok");

    await mobileTurn("follow-up");
    await mobileTurn("use-tool", "deny");
    await mobileTurn("use-tool", "allow_once");
    await mobileTurn("hang");

    const local = async (route: string, body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${daemon!.port}/api/chat/sessions${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.ok).toBe(true);
      return response.json();
    };
    const created = await local("", {
      workspaceId,
      provider: "copilot",
      model: "gpt-5",
      mode: "ask",
    });
    const localPath = "/" + created.session.sessionId;
    for (const prompt of ["desktop", "follow-up", "hang"]) {
      const { turnId } = await local(localPath + "/turns", { prompt });
      await client.waitForMessage((m) => m.type === "chat_turn_delta" && m.turnId === turnId);
      if (prompt === "hang") {
        expect(await local(localPath + "/cancel", { turnId })).toEqual({ cancelled: true });
      }
      const done = await client.waitForMessage(
        (m) => m.type === "chat_turn_finished" && m.turnId === turnId,
      );
      expect(done.status).toBe(prompt === "hang" ? "cancelled" : "completed");
    }

    const desktopHistory = await (await fetch(`http://127.0.0.1:${daemon!.port}${path}`)).text();
    for (const text of [
      "copilot[gpt-5|off]:first",
      "copilot[gpt-5|off]:follow-up",
      "tool:reject_once-id",
      "tool:allow_once-id",
    ]) {
      expect(desktopHistory).toContain(text);
    }
    client.channel.close();
  }, 20000);

  it("runs OpenCode over ACP on paired mobile and desktop and preserves history after reconnect", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-opencode-relay-"));
    tempDirs.push(root);
    const script = join(root, "opencode.mjs");
    await writeFile(script, opencodeFixture);
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://${relay.host}:${relay.port}/relay`;
    const start = async () => {
      daemon = await startDaemon({
        homeDir: join(root, "home"),
        config: {
          host: "127.0.0.1",
          port: 0,
          relayUrl,
          providers: { opencode: ProviderConfigSchema.parse({ command: [process.execPath, script] }) },
        },
        autoDiscoverDefaultAccounts: false,
      });
      const offer = parsePairingUri(daemon.createPairingOffer().uri);
      await waitUntil(() => daemon!.getRelayStatus().status === "connected");
      return offer;
    };
    const offer = await start();
    let client = await connectEncryptedClient(offer);
    const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
    await send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
    const { deviceToken } = await client.waitForMessage((m) => m.type === "auth_ok");
    let seq = 0;
    const rpc = async (method: string, path: string, body?: unknown) => {
      const id = String(++seq);
      await send({ type: "rpc_request", id, method, path, body });
      return client.waitForMessage((m) => m.type === "rpc_response" && m.id === id);
    };

    expect((await rpc("GET", "/api/providers/opencode/models")).body).toMatchObject({
      available: true,
      displayName: "OpenCode",
      accessModes: ["auto", "ask", "plan"],
      models: expect.arrayContaining([expect.objectContaining({ id: "beta/shared-model", reasoningLabels: { low: "Low", default: "Default" } })]),
    });

    const work = await rpc("POST", "/api/workspaces", { cwd: root });
    const workspaceId = (work.body as { workspace: { id: string } }).workspace.id;
    const made = await rpc("POST", "/api/chat/sessions", {
      workspaceId,
      provider: "opencode",
      model: "beta/shared-model",
      reasoningEffort: "low",
      mode: "ask",
    });
    const sessionId = (made.body as { session: { sessionId: string } }).session.sessionId;
    const path = "/api/chat/sessions/" + sessionId;

    const mobileTurn = async (prompt: string, decision?: "allow_once" | "deny") => {
      const sent = await rpc("POST", path + "/turns", { prompt });
      const { turnId } = sent.body as { turnId: string };
      if (decision) {
        const msg = await client.waitForMessage(
          (m) =>
            m.type === "chat_permission_requested" &&
            (m.permission as { turnId: string }).turnId === turnId,
        );
        const permId = (msg.permission as { id: string }).id;
        await rpc("POST", `${path}/permissions/${permId}`, { decision });
      }
      if (prompt === "hang") {
        await client.waitForMessage((m) => m.type === "chat_turn_delta" && m.turnId === turnId);
        expect((await rpc("POST", path + "/cancel", { turnId })).body).toEqual({ cancelled: true });
      }
      const done = await client.waitForMessage(
        (m) => m.type === "chat_turn_finished" && m.turnId === turnId,
      );
      expect(done.status).toBe(prompt === "hang" ? "cancelled" : "completed");
    };

    await mobileTurn("first");
    client.channel.close();
    await daemon!.close();
    await start();
    client = await connectEncryptedClient(offer);
    await send({ type: "device_auth", deviceToken });
    await client.waitForMessage((m) => m.type === "auth_ok");

    await mobileTurn("follow-up");
    await mobileTurn("use-tool", "deny");
    await mobileTurn("use-tool", "allow_once");
    await mobileTurn("hang");

    const local = async (route: string, body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${daemon!.port}/api/chat/sessions${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.ok).toBe(true);
      return response.json();
    };
    const created = await local("", {
      workspaceId,
      provider: "opencode",
      model: "beta/shared-model",
      reasoningEffort: "low",
      mode: "ask",
    });
    const localPath = "/" + created.session.sessionId;
    for (const prompt of ["desktop", "follow-up", "hang"]) {
      const { turnId } = await local(localPath + "/turns", { prompt });
      await client.waitForMessage((m) => m.type === "chat_turn_delta" && m.turnId === turnId);
      if (prompt === "hang") {
        expect(await local(localPath + "/cancel", { turnId })).toEqual({ cancelled: true });
      }
      const done = await client.waitForMessage(
        (m) => m.type === "chat_turn_finished" && m.turnId === turnId,
      );
      expect(done.status).toBe(prompt === "hang" ? "cancelled" : "completed");
    }

    const desktopHistory = await (await fetch(`http://127.0.0.1:${daemon!.port}${path}`)).text();
    for (const text of [
      "opencode[beta/shared-model|build]:first",
      "opencode[beta/shared-model|build]:follow-up",
      "tool:reject",
      "tool:once",
    ]) {
      expect(desktopHistory).toContain(text);
    }
    client.channel.close();
  }, 20000);

  it("runs fx over ACP on paired mobile and desktop and preserves history after reconnect", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-fx-relay-"));
    tempDirs.push(root);
    const script = join(root, "fx.mjs");
    await writeFile(script, fxFixture);
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://${relay.host}:${relay.port}/relay`;
    const start = async () => {
      daemon = await startDaemon({
        homeDir: join(root, "home"),
        config: {
          host: "127.0.0.1",
          port: 0,
          relayUrl,
          providers: { fx: ProviderConfigSchema.parse({ command: [process.execPath, script] }) },
        },
        autoDiscoverDefaultAccounts: false,
      });
      const offer = parsePairingUri(daemon.createPairingOffer().uri);
      await waitUntil(() => daemon!.getRelayStatus().status === "connected");
      return offer;
    };
    const offer = await start();
    let client = await connectEncryptedClient(offer);
    const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
    await send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
    const { deviceToken } = await client.waitForMessage((m) => m.type === "auth_ok");
    let seq = 0;
    const rpc = async (method: string, path: string, body?: unknown) => {
      const id = String(++seq);
      await send({ type: "rpc_request", id, method, path, body });
      return client.waitForMessage((m) => m.type === "rpc_response" && m.id === id);
    };

    expect((await rpc("GET", "/api/providers/fx/models")).body).toMatchObject({
      available: true,
      displayName: "fx",
      accessModes: ["auto", "review", "ask"],
      models: expect.arrayContaining([expect.objectContaining({ id: "m2" })]),
    });

    const work = await rpc("POST", "/api/workspaces", { cwd: root });
    const workspaceId = (work.body as { workspace: { id: string } }).workspace.id;
    const made = await rpc("POST", "/api/chat/sessions", {
      workspaceId,
      provider: "fx",
      model: "m2",
      mode: "ask",
    });
    const sessionId = (made.body as { session: { sessionId: string } }).session.sessionId;
    const path = "/api/chat/sessions/" + sessionId;

    const mobileTurn = async (prompt: string, decision?: "allow_once" | "deny") => {
      const sent = await rpc("POST", path + "/turns", { prompt });
      const { turnId } = sent.body as { turnId: string };
      if (decision) {
        const msg = await client.waitForMessage(
          (m) =>
            m.type === "chat_permission_requested" &&
            (m.permission as { turnId: string }).turnId === turnId,
        );
        const permId = (msg.permission as { id: string }).id;
        await rpc("POST", `${path}/permissions/${permId}`, { decision });
      }
      if (prompt === "hang") {
        await client.waitForMessage((m) => m.type === "chat_turn_delta" && m.turnId === turnId);
        expect((await rpc("POST", path + "/cancel", { turnId })).body).toEqual({ cancelled: true });
      }
      const done = await client.waitForMessage(
        (m) => m.type === "chat_turn_finished" && m.turnId === turnId,
      );
      expect(done.status).toBe(prompt === "hang" ? "cancelled" : "completed");
    };

    await mobileTurn("first");
    client.channel.close();
    await daemon!.close();
    await start();
    client = await connectEncryptedClient(offer);
    await send({ type: "device_auth", deviceToken });
    await client.waitForMessage((m) => m.type === "auth_ok");

    await mobileTurn("follow-up");
    await mobileTurn("use-tool", "deny");
    await mobileTurn("use-tool", "allow_once");
    await mobileTurn("hang");

    const local = async (route: string, body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${daemon!.port}/api/chat/sessions${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.ok).toBe(true);
      return response.json();
    };
    const created = await local("", {
      workspaceId,
      provider: "fx",
      model: "m2",
      mode: "ask",
    });
    const localPath = "/" + created.session.sessionId;
    for (const prompt of ["desktop", "follow-up", "hang"]) {
      const { turnId } = await local(localPath + "/turns", { prompt });
      await client.waitForMessage((m) => m.type === "chat_turn_delta" && m.turnId === turnId);
      if (prompt === "hang") {
        expect(await local(localPath + "/cancel", { turnId })).toEqual({ cancelled: true });
      }
      const done = await client.waitForMessage(
        (m) => m.type === "chat_turn_finished" && m.turnId === turnId,
      );
      expect(done.status).toBe(prompt === "hang" ? "cancelled" : "completed");
    }

    const desktopHistory = await (await fetch(`http://127.0.0.1:${daemon!.port}${path}`)).text();
    for (const text of [
      "fx[m2|ask]:first",
      "fx[m2|ask]:follow-up",
      "tool:reject_once",
      "tool:allow_once",
    ]) {
      expect(desktopHistory).toContain(text);
    }
    client.channel.close();
  }, 20000);

  it("streams the example plugin on a paired phone and follows up after host restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-phone-plugin-"));
    tempDirs.push(root);
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://${relay.host}:${relay.port}/relay`;
    const start = () => startDaemon({
      homeDir: join(root, "home"), appVersion: "0.1.64", config: { host: "127.0.0.1", port: 0, relayUrl },
      autoDiscoverDefaultAccounts: false,
    });
    daemon = await start();
    const source = fileURLToPath(new URL("../../../plugin-sdk/examples/folder-agent/", import.meta.url));
    const installed = await fetch(`http://127.0.0.1:${daemon.port}/api/plugins`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ source, turnOn: true }),
    });
    expect(await installed.json()).toMatchObject({ plugin: { status: "running" } });
    const offer = parsePairingUri(daemon.createPairingOffer().uri);
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
    let client = await connectEncryptedClient(offer);
    const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
    await send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
    const { deviceToken } = await client.waitForMessage(m => m.type === "auth_ok");
    let seq = 0;
    const rpc = async (method: string, path: string, body?: unknown) => {
      const id = String(++seq);
      await send({ type: "rpc_request", id, method, path, body });
      return client.waitForMessage(m => m.type === "rpc_response" && m.id === id);
    };
    const provider = "folder-agent";
    const work = await rpc("POST", "/api/workspaces", { cwd: root });
    const workspaceId = (work.body as { workspace: { id: string } }).workspace.id;
    const made = await rpc("POST", "/api/chat/sessions", { workspaceId, provider });
    const chat = "/api/chat/sessions/" + (made.body as { session: { sessionId: string } }).session.sessionId;
    for (const prompt of ["list", "interrupt", "again", "cancel"]) {
      expect((await rpc("GET", "/api/providers/folder-agent/models")).body).toMatchObject({ available: true });
      const sent = await rpc("POST", chat + "/turns", { prompt });
      const { turnId } = sent.body as { turnId: string };
      const asked = await client.waitForMessage(m => m.type === "chat_permission_requested" &&
        (m.permission as { turnId: string }).turnId === turnId);
      expect(client.messages.some(m => m.includes("chat_turn_delta") && m.includes(turnId))).toBe(true);
      if (prompt === "interrupt") {
        client.channel.close();
        await daemon.close();
        daemon = await start();
        await waitUntil(() => daemon!.getRelayStatus().status === "connected");
        client = await connectEncryptedClient(offer);
        await send({ type: "device_auth", deviceToken });
        await client.waitForMessage(m => m.type === "auth_ok");
        const restored = await rpc("GET", chat);
        expect(restored.body).toMatchObject({ session: { status: "idle", pendingPermissions: [], activeTurnId: null } });
        expect(JSON.stringify(restored.body)).toContain("Contents of this folder");
        continue;
      }
      if (prompt === "cancel") await rpc("POST", chat + "/cancel");
      else {
        const { id } = asked.permission as { id: string };
        expect((await rpc("POST", chat + "/permissions/" + id, { decision: "allow_once" })).status).toBe(200);
      }
      const done = await client.waitForMessage(m => m.type === "chat_turn_finished" && m.turnId === turnId);
      expect(done.status).toBe(prompt === "cancel" ? "cancelled" : "completed");
    }
    const desktop = await fetch(`http://127.0.0.1:${daemon.port}${chat}`);
    expect((await desktop.text()).match(/Contents of this folder/g)).toHaveLength(2);
    client.channel.close();
  });

  it("shares a paired phone update with the Mac without accepting launch arguments", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-update-"));
    tempDirs.push(root);
    const bin = join(root, ".local/bin");
    const versions = join(root, ".local/share/claude/versions");
    await mkdir(bin, { recursive: true });
    await mkdir(versions, { recursive: true });
    await writeFile(join(versions, "1.0.0"), '#!/bin/sh\n[ "$1" = update ] || exit 1\n/bin/ln -sf "$HOME/.local/share/claude/versions/1.1.0" "$HOME/.local/bin/claude"\n', { mode: 0o755 });
    await writeFile(join(versions, "1.1.0"), "#!/bin/sh\necho 1.1.0\n", { mode: 0o755 });
    await symlink(join(versions, "1.0.0"), join(bin, "claude"));
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    daemon = await startDaemon({
      homeDir: join(root, "home"), baseEnv: { PATH: bin, HOME: root },
      config: { host: "127.0.0.1", port: 0, relayUrl: `ws://${relay.host}:${relay.port}/relay` },
      autoDiscoverDefaultAccounts: false,
      customAgentSecretStore: createMemorySecretStore(),
    });
    const offer = parsePairingUri(daemon.createPairingOffer().uri);
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
    const client = await connectEncryptedClient(offer);
    const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
    const original = globalThis.fetch;
    const lookup = vi.spyOn(globalThis,"fetch").mockImplementation((url, init) =>
      String(url) === "https://downloads.claude.ai/claude-code-releases/latest"
        ? Promise.resolve(new Response("1.1.0")) : original(url,init));
    try {
      await send({ type:"pair_redeem",inviteToken:offer.inviteToken,deviceName:"Phone" });
      await client.waitForMessage(m=>m.type==="auth_ok");
      const path = "/api/cli-updates";
      const local = `http://127.0.0.1:${daemon.port}${path}`;
      expect((await (await fetch(local)).json()).items).toContainEqual(expect.objectContaining({provider:"claude",status:"available"}));
      for(const [id,body,expected] of [
        ["reject",{version:"1.1.0",args:["ignored"]},400],
        ["install",{version:"1.1.0"},200],
      ] as const){
        await send({type:"rpc_request",id,method:"POST",path:path+"/claude",body});
        const result=await client.waitForMessage(m=>m.type==="rpc_response"&&m.id===id);
        expect(result.status).toBe(expected);
      }
      await vi.waitFor(async()=>expect((await (await fetch(local)).json()).items).toContainEqual(
        expect.objectContaining({provider:"claude",status:"updated",installed:"1.1.0"})));
    } finally {
      lookup.mockRestore();
      client.channel.close();
    }
  });

  it("adds a catalog ID once across desktop and phone, launches and reconnects disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-catalog-"));
    tempDirs.push(root);
    await writeFile(
      join(root, "cursor-agent"),
      cursorFixture, { mode: 0o755 },
    );
    vi.stubEnv("PATH", root + ":" + process.env.PATH);
    try {
      relay = await startRelay({ host: "127.0.0.1", port: 0 });
      daemon = await startDaemon({
        homeDir: join(root, "home"),
        config: { host: "127.0.0.1", port: 0, relayUrl: `ws://${relay.host}:${relay.port}/relay` },
        autoDiscoverDefaultAccounts: false,
      });
      const offer = parsePairingUri(daemon.createPairingOffer().uri);
      await waitUntil(() => daemon!.getRelayStatus().status === "connected");
      const path = "/api/agent-catalog";
      let client = await connectEncryptedClient(offer);
      const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
      await send({ type: "rpc_request", id: "early", method: "POST", path, body: { id: "cursor" } });
      await client.waitForMessage((m) => m.type === "auth_error");
      client.channel.close();
      client = await connectEncryptedClient(offer);
      await send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
      const { deviceToken } = await client.waitForMessage((m) => m.type === "auth_ok");
      let seq = 0;
      const rpc = async (method: string, path: string, body?: unknown) => {
        const id = String(++seq);
        await send({ type: "rpc_request", id, method, path, body });
        return client.waitForMessage((m) => m.type === "rpc_response" && m.id === id);
      };
      for (const field of ["args", "env", "executable", "config"]) {
        expect((await rpc("POST", path, { id: "cursor", [field]: "invalid" })).status).toBe(400);
      }
      expect((await rpc("POST", path, { id: "unknown" })).status).toBe(404);
      const added = await rpc("POST", path, { id: "cursor" });
      expect(added.status).toBe(200);
      const { agents } = added.body as { agents: CatalogStatus[] };
      const provider = agents.find((a) => a.id === "cursor")!.provider;
      expect(JSON.stringify(agents)).not.toContain("cursor-agent");
      const made = await rpc("POST", "/api/chat/sessions", { workspaceId: null, provider });
      const { sessionId } = (made.body as { session: { sessionId: string } }).session;
      const chat = "/api/chat/sessions/" + sessionId;
      expect((await rpc("POST", chat + "/turns", { prompt: "hello" })).status).toBe(202);
      const finished = await client.waitForMessage(
        (m) => m.type === "chat_turn_finished" && m.sessionId === sessionId,
      );
      expect(finished.status).toBe("completed");
      expect((await rpc("POST", path, { id: "cursor", enabled: false })).status).toBe(200);
      client.channel.close();
      client = await connectEncryptedClient(offer);
      await send({ type: "device_auth", deviceToken });
      await client.waitForMessage((m) => m.type === "auth_ok");
      expect((await rpc("GET", path)).body).toMatchObject({
        agents: expect.arrayContaining([expect.objectContaining({ id: "cursor", provider, enabled: false })]),
      });
      expect((await rpc("POST", chat + "/turns", { prompt: "again" })).status).not.toBe(202);
      const pair = await Promise.all([
        rpc("POST", path, { id: "amp-acp" }),
        fetch(`http://127.0.0.1:${daemon.port}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "amp-acp" }),
        }),
      ]);
      expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
      client.channel.close();
    } finally {
      vi.unstubAllEnvs();
    }
  }, 20000);

  it.each([
    ["hoplite", "Hoplite", installHoplite],
    ["oh-my-pi", "Oh My Pi", installOmp],
  ] as const)("runs %s from the catalog on paired mobile and desktop and keeps its history after a reconnect", async (catalogId, displayName, install) => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-catalog-relay-"));
    tempDirs.push(root);
    const cli = await install(root);
    vi.stubEnv("HOME", cli.env.HOME);
    vi.stubEnv("PATH", cli.env.PATH);
    try {
      relay = await startRelay({ host: "127.0.0.1", port: 0 });
      const relayUrl = `ws://${relay.host}:${relay.port}/relay`;
      const start = async () => {
        daemon = await startDaemon({
          homeDir: join(root, "home"),
          config: { host: "127.0.0.1", port: 0, relayUrl },
          autoDiscoverDefaultAccounts: false,
        });
        const offer = parsePairingUri(daemon.createPairingOffer().uri);
        await waitUntil(() => daemon!.getRelayStatus().status === "connected");
        return offer;
      };
      const offer = await start();
      let client = await connectEncryptedClient(offer);
      const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
      await send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
      const { deviceToken } = await client.waitForMessage((m) => m.type === "auth_ok");
      let seq = 0;
      const phone = async (method: string, path: string, body?: unknown) => {
        const id = String(++seq);
        await send({ type: "rpc_request", id, method, path, body });
        return (await client.waitForMessage((m) => m.type === "rpc_response" && m.id === id)).body;
      };
      const desktop = async (method: string, path: string, body?: unknown) =>
        (await fetch(`http://127.0.0.1:${daemon!.port}${path}`, {
          method,
          headers: { "content-type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        })).json();

      const { agents } = (await phone("POST", "/api/agent-catalog", { id: catalogId })) as { agents: CatalogStatus[] };
      const added = agents.find((agent) => agent.id === catalogId)!;
      // Hoplite is found in ~/.local/bin, which is not on PATH.
      expect(added).toMatchObject({ available: true, enabled: true });
      const { provider } = added;
      expect(await phone("GET", `/api/providers/${provider}/models`)).toMatchObject({
        available: true, displayName, accessModes: ["ask"],
      });

      const work = (await phone("POST", "/api/workspaces", { cwd: root })) as { workspace: { id: string } };

      type Call = (method: string, path: string, body?: unknown) => Promise<unknown>;
      const open = async (call: Call) => {
        const made = await call("POST", "/api/chat/sessions", { workspaceId: work.workspace.id, provider });
        return "/api/chat/sessions/" + (made as { session: { sessionId: string } }).session.sessionId;
      };
      const turn = async (call: Call, chat: string, prompt: string, decision?: string) => {
        const { turnId } = (await call("POST", chat + "/turns", { prompt })) as { turnId: string };
        if (decision) {
          const asked = await client.waitForMessage(
            (m) => m.type === "chat_permission_requested" && (m.permission as { turnId: string }).turnId === turnId,
          );
          await call("POST", `${chat}/permissions/${(asked.permission as { id: string }).id}`, { decision });
        }
        if (prompt === "wait") {
          await client.waitForMessage((m) => m.type === "chat_turn_delta" && m.turnId === turnId);
          expect(await call("POST", chat + "/cancel", { turnId })).toEqual({ cancelled: true });
        }
        return (await client.waitForMessage((m) => m.type === "chat_turn_finished" && m.turnId === turnId)).status;
      };

      const fromPhone = await open(phone);
      expect(await turn(phone, fromPhone, "first")).toBe("completed");
      client.channel.close();
      await daemon!.close();
      await start();
      client = await connectEncryptedClient(offer);
      await send({ type: "device_auth", deviceToken });
      await client.waitForMessage((m) => m.type === "auth_ok");

      const fromDesktop = await open(desktop);
      for (const [call, chat] of [[phone, fromPhone], [desktop, fromDesktop]] as const) {
        if (catalogId === "oh-my-pi") {
          await call("PATCH", chat, { model: "mock/b", reasoningEffort: "high" });
        }
        expect(await turn(call, chat, "again")).toBe("completed");
        if (catalogId === "oh-my-pi") {
          const { session } = await call("GET", chat) as { session: { contextUsage: { id: string } } };
          expect(session.contextUsage).toMatchObject({ used: 900, window: 32768, compact: true });
          // The finish notification precedes removal of the active turn.
          await vi.waitFor(async () => {
            const changed = await call("PATCH", chat, { contextChange: { id: session.contextUsage.id, value: "compact" } });
            expect(changed).toHaveProperty("session");
          }, 5000);
          await vi.waitFor(async () => {
            const result = await call("GET", chat);
            expect(result).toMatchObject({ session: { status: "idle" } });
            expect(JSON.stringify(result)).toContain("resumed /compact");
          }, 5000);
        }
        expect(await turn(call, chat, "run a command", "deny")).toBe("completed");
        expect(await turn(call, chat, "run a command", "allow_once")).toBe("completed");
        expect(await turn(call, chat, "lose connection")).toBe("error");
        expect(await turn(call, chat, "no credits")).toBe("error");
        expect(await turn(call, chat, "wait")).toBe("cancelled");
      }
      if (catalogId === "oh-my-pi") {
        const wire = (await readFile(join(root, "omp.ndjson"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
        const turns = wire.filter(m => m.method === "session/prompt" && m.params.prompt.at(-1).text === "again");
        expect(turns).toHaveLength(2);
        for (const turn of turns) {
          const settings = wire.slice(0, wire.indexOf(turn)).filter(m =>
            m.method === "session/set_config_option" && m.params.sessionId === turn.params.sessionId);
          expect(settings.map(m => [m.params.configId, m.params.value])).toContainEqual(["model", "mock/b"]);
          expect(settings.map(m => [m.params.configId, m.params.value])).toContainEqual(["thinking", "high"]);
        }
      }
      const history = JSON.stringify(await desktop("GET", fromPhone));
      for (const text of ["new first", "resumed again", "rejected", "approved"]) expect(history).toContain(text);
      client.channel.close();
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30000);

  it("allows paired chat but keeps custom commands and credentials on the host", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-dynamic-"));
    tempDirs.push(root);
    const script = join(root, "agent.mjs");
    await writeFile(script, registeredFixture.replace('"confirm"', '"ask"')
      .replace('send({ method: "session/update"', 'for (const part of [text, "fixture-", "secret"]) send({ method: "session/update"')
      .replace('type: "text", text }','type: "text", text: part }'));
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    daemon = await startDaemon({
      homeDir: join(root, "home"),
      config: { host: "127.0.0.1", port: 0, relayUrl: `ws://${relay.host}:${relay.port}/relay` },
      autoDiscoverDefaultAccounts: false,
      customAgentSecretStore: createMemorySecretStore(),
    });
    const offer = parsePairingUri(daemon.createPairingOffer().uri);
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
    const client = await connectEncryptedClient(offer);
    const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
    await send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
    await client.waitForMessage(m => m.type === "auth_ok");
    let seq = 0;
    const rpc = async (method: string, path: string, body?: unknown) => {
      const id = String(++seq);
      await send({ type: "rpc_request", id, method, path, body });
      return client.waitForMessage(m => m.type === "rpc_response" && m.id === id);
    };
    const config = "/api/custom-agents";
    expect((await rpc("GET", config)).status).toBe(403);
    expect((await rpc("POST", config, { executable: "test" })).status).toBe(403);
    const created = await fetch(`http://127.0.0.1:${daemon.port}${config}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name:"Mobile agent", executable:process.execPath, args:[script,"custom-acp"],
        env:{TEST_PROVIDER:"yes",API_KEY:"fixture-secret"}, enabled:true }),
    });
    const {agents:[{id:provider}]} = await created.json();
    const snapshot = await rpc("GET", `/api/providers/${provider}/models`);
    expect(snapshot.body).toMatchObject({provider,displayName:"Mobile agent",available:true,binaryPath:null});
    expect(JSON.stringify(snapshot)).not.toContain(script);
    const made = await rpc("POST","/api/chat/sessions",{workspaceId:null,provider});
    const sessionId = (made.body as { session:{sessionId:string} }).session.sessionId;
    const path = "/api/chat/sessions/" + sessionId;
    expect((await rpc("POST",path+"/turns",{prompt:"first"})).status).toBe(202);
    await client.waitForMessage(m => m.type === "chat_turn_finished" && m.sessionId === sessionId);
    const result = JSON.stringify((await rpc("GET",path)).body);
    expect(result).toContain("new first");
    expect(result).not.toContain("fixture-secret");
    const text = client.messages.map(m => JSON.parse(m)).filter(event => event.type === "chat_turn_delta")
      .map(event => event.delta).join("");
    expect(text).toContain("new first");
    expect(text).not.toContain("fixture-secret");
    client.channel.close();
  });

  it("runs a discovered provider on a paired phone and reopens it after reconnect", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-dynamic-"));
    tempDirs.push(root);
    const script = join(root, "agent.mjs");
    await writeFile(script, registeredFixture);
    const provider = "phone-test";
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://${relay.host}:${relay.port}/relay`;
    const start = async (installed: boolean) => {
      daemon = await startDaemon({
        homeDir: join(root, "home"),
        config: { host: "127.0.0.1", port: 0, relayUrl },
        autoDiscoverDefaultAccounts: false,
        providerRegistrations: installed ? [{
          source: "fixture",
          adapter: {
            id: provider,
            async discoverModels() { return { binaryPath: process.execPath, models: [] }; },
            buildLaunchSpec() {
              return { provider, command: process.execPath, args: [script, "custom-acp"],
                env: { TEST_PROVIDER: "yes" }, modeId: "confirm", model: "test-model",
                supportsAppendSystemPrompt: false, systemPromptDelivery: "prepend_first_prompt" };
            },
          },
        }] : [],
      });
      const offer = parsePairingUri(daemon.createPairingOffer().uri);
      await waitUntil(() => daemon!.getRelayStatus().status === "connected");
      return offer;
    };
    const offer = await start(true);
    let client = await connectEncryptedClient(offer);
    const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
    await send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
    const { deviceToken } = await client.waitForMessage(m => m.type === "auth_ok");
    let seq = 0;
    const rpc = async (method: string, path: string, body?: unknown) => {
      const id = String(++seq);
      await send({ type: "rpc_request", id, method, path, body });
      return client.waitForMessage(m => m.type === "rpc_response" && m.id === id);
    };
    const reconnect = async (installed: boolean) => {
      client.channel.close();
      await daemon!.close();
      await start(installed);
      client = await connectEncryptedClient(offer);
      await send({ type: "device_auth", deviceToken });
      await client.waitForMessage(m => m.type === "auth_ok");
    };
    const models = `/api/providers/${provider}/models`;
    expect((await rpc("GET", models)).body).toMatchObject({ provider, available: true });
    const work = await rpc("POST", "/api/workspaces", { cwd: root });
    const workspaceId = (work.body as { workspace: { id: string } }).workspace.id;
    const schedule = { prompt: "later", cwd: root, cron: "0 9 1 * *", timeZone: "UTC" };
    expect((await rpc("POST", "/api/schedules", { ...schedule, provider: "missing" })).status).toBe(400);
    expect((await rpc("POST", "/api/schedules", { ...schedule, provider })).status).toBe(201);
    expect(await rpc("POST", "/api/chat/sessions", { workspaceId, provider, mode: "plan" }))
      .toMatchObject({ status: 409, body: { error: "chat_settings_held" } });
    const made = await rpc("POST", "/api/chat/sessions", { workspaceId, provider, model: "test-model" });
    expect(made.status).toBe(201);
    const sessionId = (made.body as { session: { sessionId: string } }).session.sessionId;
    const path = "/api/chat/sessions/" + sessionId;
    const turn = async (prompt: string) => {
      const result = await rpc("POST", path + "/turns", { prompt });
      expect(result.status).toBe(202);
      const done = await client.waitForMessage(m => m.type === "chat_turn_finished" && m.sessionId === sessionId);
      expect(done.status).toBe("completed");
    };
    await turn("first");
    await reconnect(false);
    expect((await rpc("GET", models)).status).toBe(404);
    expect(JSON.stringify((await rpc("GET", path)).body)).toContain("new first");
    expect(await rpc("POST", path + "/turns", { prompt: "blocked" })).toMatchObject({
      status: 409, body: { error: "provider_unavailable" },
    });
    await reconnect(true);
    await turn("again");
    const desktop = await fetch(`http://127.0.0.1:${daemon!.port}${path}`);
    expect(await desktop.text()).toContain("resumed again");
    client.channel.close();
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

    const offerRes = daemon.createPairingOffer();
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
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

    daemon.createPairingOffer();
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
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

  it("runs chats, approvals, diffs, and terminals from a paired device and keeps accounts and daemon settings on the Mac", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-remote-control-"));
    tempDirs.push(root);
    const workDir = join(root, "repo");
    const runLog = join(root, "runs.log");
    await mkdir(workDir, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: workDir,
      });
    git("init", "-q");
    await writeFile(join(workDir, "note.txt"), "before\n");
    git("add", ".");
    git("commit", "-qm", "test: add note");
    await writeFile(join(workDir, "note.txt"), "after\n");

    // Logs every start, asks for one approval, then answers. "hang" waits for an interrupt.
    const cli = join(root, "fake-claude.mjs");
    await writeFile(
      cli,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const out = (m) => console.log(JSON.stringify(m));
const text = (t) => out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: t } } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    appendFileSync(${JSON.stringify(runLog)}, "run\\n");
    if (JSON.stringify(msg).includes("hang")) {
      out({ type:"assistant", message:{ content:[{type:"tool_use",id:"screen",name:"Bash",input:{command:"adb shell input text hidden-value"}}] } });
      return text("Working");
    }
    out({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } } });
  } else if (msg.type === "control_response") {
    text("Answer after " + msg.response?.response?.behavior + " [notes](<" + process.cwd() + "/note.txt>)");
    out({ type: "result", subtype: "success", is_error: false });
    process.exit(0);
  } else if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
    out({ type: "result", subtype: "interrupted", is_error: false });
    process.exit(0);
  }
});
`,
      { mode: 0o755 },
    );

    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    daemon = await startDaemon({
      homeDir: join(root, "home"),
      config: {
        host: "127.0.0.1",
        port: 0,
        relayUrl: `ws://${relay.host}:${relay.port}/relay`,
        providers: { claude: { command: cli } } as never,
      },
      scannerRoots: {
        claudeDir: join(root, "claude"),
        codexDir: join(root, "codex"),
        geminiDir: join(root, "gemini"),
      },
      autoDiscoverDefaultAccounts: false,
    });
    const offer = parsePairingUri(daemon.createPairingOffer().uri);
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");

    // Nothing but authentication is accepted before pairing.
    const stranger = await connectEncryptedClient(offer);
    await stranger.channel.send(
      JSON.stringify({ type: "terminal_input", terminalId: "term-x", data: "id\n" }),
    );
    expect((await stranger.waitForMessage((m) => m.type === "auth_error")).code).toBe(
      "invalid_token",
    );
    await stranger.closedPromise;

    const client = await connectEncryptedClient(offer);
    const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
    await send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
    const authOk = await client.waitForMessage((m) => m.type === "auth_ok");
    const hello = await client.waitForMessage((m) => m.type === "hello");
    expect(hello).toMatchObject({ chatSessions: [], terminals: [] });
    expect(hello.daemonBootId).toEqual(expect.any(String));
    for (const key of ["accounts", "onboardingSessions", "pairedDevices", "relayStatus"]) {
      expect(hello).not.toHaveProperty(key);
    }

    let seq = 0;
    const rpc = async (method: string, path: string, body?: unknown) => {
      const id = `rpc-${(seq += 1)}`;
      await send({ type: "rpc_request", id, method, path, body });
      const res = await client.waitForMessage((m) => m.type === "rpc_response" && m.id === id);
      return res as unknown as { status: number; body: never };
    };
    const denied: Array<[string, string, unknown?]> = [
      ["GET", "/api/accounts"],
      ["POST", "/api/accounts/onboarding", { provider: "claude" }],
      ["PATCH", "/api/accounts/claude/policy", { autoFallbackEnabled: false }],
      ["GET", "/api/config"],
      ["GET", "/api/login-item"],
      ["PUT", "/api/login-item", { openAtLogin: true }],
      ["GET", "/api/profiles"],
      ["POST", "/api/pairing/offer"],
      ["GET", "/api/relay/status"],
    ];
    for (const [method, path, body] of denied) {
      expect((await rpc(method, path, body)).status, `${method} ${path}`).toBe(403);
    }
    // The agent tools server is for agents on this computer only.
    expect((await rpc("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(
      404,
    );

    // Workspace and diff
    const added = await rpc("POST", "/api/workspaces", { cwd: workDir });
    expect(added.status).toBe(201);
    const workspaceId = (added.body as { workspace: { id: string } }).workspace.id;
    const diff = await rpc("GET", `/api/workspaces/${workspaceId}/diff?scope=uncommitted`);
    expect(diff.status).toBe(200);
    expect(JSON.stringify(diff.body)).toContain("+after");

    // Schedules: a paired device can set one up, see it, pause it and run it.
    const planned = await rpc("POST", "/api/schedules", {
      prompt: "hang",
      cwd: workDir,
      provider: "claude",
      cron: "0 9 1 * *",
      timeZone: "UTC",
    });
    expect(planned.status).toBe(201);
    const scheduleId = (planned.body as { schedule: { id: string } }).schedule.id;
    const paused = await rpc("POST", `/api/schedules/${scheduleId}/pause`);
    expect(paused.body).toMatchObject({ schedule: { status: "paused" } });
    expect((await rpc("GET", "/api/schedules")).body).toMatchObject({
      schedules: [{ id: scheduleId, status: "paused" }],
    });
    expect((await rpc("POST", `/api/schedules/${scheduleId}/run`)).status).toBe(200);
    await client.waitForMessage((m) => m.type === "schedules_updated");
    expect((await rpc("GET", `/api/schedules/${scheduleId}`)).body).toMatchObject({
      schedule: { runs: [{ trigger: "manual", status: "running" }] },
    });
    expect((await rpc("DELETE", `/api/schedules/${scheduleId}`)).body).toEqual({ deleted: true });

    // Plugins: a paired device can add one, use it and remove it.
    const example = fileURLToPath(
      new URL("../../../plugin-sdk/examples/word-count/", import.meta.url),
    );
    const pluginAdded = await rpc("POST", "/api/plugins", { source: example, turnOn: true });
    expect(pluginAdded).toMatchObject({ status: 201, body: { plugin: { status: "running" } } });
    expect((await rpc("POST", "/api/plugins/word-count/requests/last")).body).toEqual({
      output: null,
    });
    await client.waitForMessage((m) => m.type === "plugins_updated");
    expect((await rpc("DELETE", "/api/plugins/word-count")).body).toEqual({ removed: true });

    // Chat: the same request ID never starts the CLI twice.
    const created = await rpc("POST", "/api/chat/sessions", { workspaceId, provider: "claude" });
    expect(created.status).toBe(201);
    const { sessionId } = (created.body as { session: { sessionId: string } }).session;
    const chat = `/api/chat/sessions/${sessionId}`;

    // A paired device changes the settings without sending a message.
    const changed = await rpc("PATCH", chat, { mode: "ask", model: "opus", reasoningEffort: "high" });
    expect(changed.status).toBe(200);
    expect((changed.body as { session: object }).session).toMatchObject({
      mode: "ask",
      model: "opus",
      reasoningEffort: "high",
    });
    expect((await rpc("PATCH", chat, {})).status).toBe(400);
    expect((await rpc("PATCH", "/api/chat/sessions/chat-missing", { mode: "plan" })).status).toBe(404);
    expect((await rpc("PATCH", chat, { mode: "ask", model: null, reasoningEffort: null })).status).toBe(200);
    // A device whose view is out of date cannot widen access by sending a message.
    const stale = await rpc("POST", `${chat}/turns`, { prompt: "go", mode: "auto" });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: "access_mode_changed" });
    expect((await rpc("PATCH", chat, { mode: "auto" })).status).toBe(200);

    // A file larger than one chunk goes up over the relay and travels with the message.
    const file = Buffer.alloc(ATTACHMENT_CHUNK_BYTES + 10, 7);
    const uploadId = "paired-upload-0001";
    const request = { uploadId, name: "scan.pdf", mimeType: "application/pdf", size: file.length };
    expect((await rpc("POST", `${chat}/attachments`, request)).status).toBe(201);
    for (let offset = 0; offset < file.length; offset += ATTACHMENT_CHUNK_BYTES) {
      const data = file.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES).toString("base64");
      const sent = await rpc("PUT", `${chat}/attachments/${uploadId}/chunk`, { offset, data });
      expect(sent.status).toBe(200);
    }
    expect((await rpc("GET", `${chat}/attachments/${uploadId}`)).body).toMatchObject({
      complete: true,
    });
    expect(await readFile(join(root, "home", "attachments", sessionId, uploadId, "scan.pdf"))).toEqual(
      file,
    );
    const downloaded: Buffer[] = [];
    for (let offset = 0; ; ) {
      const part = await rpc("GET", `${chat}/attachments/${uploadId}/chunk?offset=${offset}`);
      expect(part.status).toBe(200);
      const body = part.body as { data: string; done: boolean; size: number };
      expect(body.size).toBe(file.length);
      const chunk = Buffer.from(body.data, "base64");
      downloaded.push(chunk);
      offset += chunk.length;
      if (body.done) break;
    }
    expect(Buffer.concat(downloaded)).toEqual(file);

    const turn = {
      prompt: "Run it",
      mode: "ask",
      clientRequestId: "a".repeat(32),
      attachmentIds: [uploadId],
    };
    const first = await rpc("POST", `${chat}/turns`, turn);
    const repeated = await rpc("POST", `${chat}/turns`, turn);
    expect([first.status, repeated.status]).toEqual([202, 202]);
    const { turnId } = first.body as { turnId: string };
    expect((repeated.body as { turnId: string }).turnId).toBe(turnId);
    expect((await rpc("POST", `${chat}/turns`, { prompt: "other" })).status).toBe(409);

    // Approval
    const asked = await client.waitForMessage((m) => m.type === "chat_permission_requested");
    const permissionId = (asked.permission as { id: string }).id;
    const approval = `${chat}/permissions/${permissionId}`;
    expect((await rpc("POST", approval, { decision: "allow_once" })).status).toBe(200);
    expect((await rpc("POST", approval, { decision: "deny" })).status).toBe(404);
    await client.waitForMessage((m) => m.type === "chat_turn_finished" && m.turnId === turnId);
    expect(client.messages.some((m) => m.includes("chat_turn_delta"))).toBe(true);
    expect(JSON.stringify((await rpc("GET", chat)).body)).toContain("Answer after allow");
    const result = (await rpc("GET", chat)).body as { session: {messages: {id: string; role: string}[]} };
    const messageId = result.session.messages.find(m => m.role === "assistant")!.id;
    const notePath = await realpath(join(workDir, "note.txt"));
    expect(JSON.stringify(result)).toContain(notePath);
    const read = { messageId, path: notePath, offset: 0 };
    expect((await rpc("POST", `${chat}/reply-file`, read)).body).toMatchObject({
      data: Buffer.from("after\n").toString("base64"), mime: "text/plain",
    });
    expect((await rpc("POST", `${chat}/reply-file`, { ...read, path: runLog })).status).toBe(404);
    expect(JSON.stringify((await rpc("GET", chat)).body)).toContain("scan.pdf");
    expect(((await rpc("POST", `${chat}/turns`, turn)).body as { turnId: string }).turnId).toBe(
      turnId,
    );
    expect(await readFile(runLog, "utf8")).toBe("run\n");

    // A Mac decision wins even if the phone still has the approval card open.
    const again = await rpc("POST", chat + "/turns", { prompt: "Run again", mode: "ask" });
    expect(again.status).toBe(202);
    const againId = (again.body as { turnId: string }).turnId;
    const pending = await client.waitForMessage(
      (m) => m.type === "chat_permission_requested" && (m.permission as { turnId: string }).turnId === againId,
    );
    const path = chat + "/permissions/" + (pending.permission as { id: string }).id;
    const deniedOnMac = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(deniedOnMac.status).toBe(200);
    expect((await rpc("POST", path, { decision: "allow_once" })).status).toBe(404);
    await client.waitForMessage((m) => m.type === "chat_turn_finished" && m.turnId === againId);
    expect(JSON.stringify((await rpc("GET", chat)).body)).toContain("Answer after deny");
    expect(await readFile(runLog, "utf8")).toBe("run\nrun\n");

    // Stop: a late request for the finished turn leaves the running one alone.
    const hanging = await rpc("POST", `${chat}/turns`, { prompt: "hang" });
    const hangingTurn = (hanging.body as { turnId: string }).turnId;
    await client.waitForMessage(m => m.type === "chat_tool_call" && m.turnId === hangingTurn);
    const activity = await rpc("GET", "/api/activity");
    expect(activity.body).toMatchObject({groups:expect.arrayContaining([
      {sessionId,rows:[expect.objectContaining({target:"Android device",mode:"control"})]}
    ])});
    expect(JSON.stringify(activity.body)).not.toContain("hidden-value");
    expect((await rpc("GET", chat)).status).toBe(200);
    expect((await rpc("POST", `${chat}/cancel`, { turnId })).body).toEqual({ cancelled: false });
    expect((await rpc("POST", `${chat}/cancel`, { turnId: hangingTurn })).body).toEqual({
      cancelled: true,
    });

    // A transcript over the remote size budget still opens, without its oldest part.
    const long = { prompt: `hang ${"x".repeat(300_000)}` };
    const answers = [
      await rpc("POST", `${chat}/turns`, long),
      await rpc("GET", chat),
      await rpc("GET", "/api/chat/sessions"),
    ];
    expect(answers.map((a) => a.status)).toEqual([202, 200, 200]);
    for (const { body } of answers) {
      expect(JSON.stringify(body)).toContain('"transcriptTruncated":true');
    }
    // Only imported sessions can be archived, and trying must not stop the running turn.
    expect((await rpc("POST", `/api/sessions/${sessionId}/archive`)).status).toBe(404);
    expect(JSON.stringify((await rpc("GET", chat)).body)).toContain('"status":"running"');

    // So does a diff that would not fit a frame.
    for (let i = 0; i < 20; i += 1) {
      await writeFile(join(workDir, `big-${i}.txt`), `${"quoted \"text\"\n".repeat(7_000)}`);
    }
    const bigDiff = await rpc("GET", `/api/workspaces/${workspaceId}/diff?scope=uncommitted`);
    expect(bigDiff.status).toBe(200);
    expect(bigDiff.body).toMatchObject({ truncated: true });

    // Terminal
    const term = await rpc("POST", "/api/terminals", { workspaceId, cols: 80, rows: 24 });
    expect(term.status).toBe(201);
    const terminalId = (term.body as { terminal: { id: string } }).terminal.id;
    await client.waitForMessage((m) => m.type === "terminals_updated");
    await send({ type: "terminal_attach", terminalId });
    await client.waitForMessage((m) => m.type === "terminal_snapshot");
    await send({ type: "terminal_resize", terminalId, cols: 44, rows: 17 });
    await client.waitForMessage(
      (m) => m.type === "terminal_size" && m.terminalId === terminalId && m.cols === 44 && m.rows === 17,
    );
    await send({ type: "terminal_input", terminalId, data: "echo remote-$((40 + 2))\n" });
    await client.waitForMessage(
      (m) => m.type === "terminal_output" && String(m.data).includes("remote-42"),
      10_000,
    );

    // Account events stay on the Mac.
    await daemon.updateProviderAccountPolicy("claude", { autoFallbackEnabled: false });
    await daemon.updateSidebarState({ visibility: { compactMode: true } });
    await client.waitForMessage((m) => m.type === "sidebar_state_updated");
    const types = new Set(client.messages.map((raw) => (JSON.parse(raw) as { type: string }).type));
    expect([...types].sort()).toEqual([
      "auth_ok",
      "chat_permission_requested",
      "chat_permission_resolved",
      "chat_session_updated",
      "chat_tool_call",
      "chat_turn_delta",
      "chat_turn_finished",
      "hello",
      "plugins_updated",
      "rpc_response",
      "schedules_updated",
      "sessions_updated",
      "sidebar_state_updated",
      "terminal_output",
      "terminal_size",
      "terminal_snapshot",
      "terminals_updated",
    ]);

    // An invite made through the terminal must not let the device back in after it is revoked.
    const heldInvite = parsePairingUri(daemon.createPairingOffer().uri);

    // Revoking cuts the device off; the terminal keeps running on the Mac but takes no more input.
    const written = join(workDir, "after-revoke");
    const revoked = daemon.revokePairedDevice((authOk.device as { id: string }).id);
    await send({ type: "terminal_input", terminalId, data: `touch ${written}\n` }).catch(() => {});
    expect(await revoked).toBe(true);
    await client.closedPromise;
    await new Promise((r) => setTimeout(r, 300));
    await expect(stat(written)).rejects.toThrow();
    expect(daemon.listTerminals()).toHaveLength(1);
    // A new offer brings the Mac back to the relay; the invite from before the revoke stays dead.
    daemon.createPairingOffer({ rotate: false });
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
    const back = await connectEncryptedClient(heldInvite);
    await back.channel.send(
      JSON.stringify({ type: "pair_redeem", inviteToken: heldInvite.inviteToken, deviceName: "P" }),
    );
    expect((await back.waitForMessage((m) => m.type === "auth_error")).code).toBe("invalid_invite");
  }, 30_000);

  it("gives a paired device a long session list in parts, older messages, and only what changed", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-remote-list-"));
    tempDirs.push(root);
    const homeDir = join(root, "home");
    const now = "2026-12-25T01:00:00.000Z";
    const workspace = { id: "ws-1", name: "repo", cwd: root, createdAt: now, updatedAt: now };
    await mkdir(join(homeDir, "chat-sessions"), { recursive: true });
    await writeFile(join(homeDir, "workspaces.json"), JSON.stringify([workspace]));
    await writeFile(
      join(homeDir, "imported-sessions.json"),
      JSON.stringify(
        Array.from({ length: 1_000 }, (_, i) => ({
          id: `sess-${i}`,
          workspaceId: "ws-1",
          provider: "claude",
          nativeId: `native-${i}`,
          cwd: root,
          title: `Session ${i}`,
          firstPromptPreview: "Add a test for the cart total. ".repeat(5),
          lastPromptPreview: null,
          updatedAt: new Date(Date.parse(now) - i * 1000).toISOString(),
          importedAt: now,
          archivedAt: null,
          messageCount: 1,
          transcriptTruncated: false,
        })),
      ),
    );
    await writeFile(
      join(homeDir, "chat-sessions", "chat-long.json"),
      JSON.stringify({
        sessionId: "chat-long",
        workspaceId: "ws-1",
        provider: "claude",
        title: "Long chat",
        cwd: root,
        messages: Array.from({ length: 60 }, (_, i) => ({
          id: `m${i}`,
          role: i % 2 ? "assistant" : "user",
          text: `${i} `.repeat(1_000),
          timestamp: now,
        })),
        updatedAt: now,
      }),
    );
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0, relayUrl: `ws://${relay.host}:${relay.port}/relay` },
      scannerRoots: {
        claudeDir: join(root, "claude"),
        codexDir: join(root, "codex"),
        geminiDir: join(root, "gemini"),
      },
      autoDiscoverDefaultAccounts: false,
    });
    const offer = parsePairingUri(daemon.createPairingOffer().uri);
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
    const client = await connectEncryptedClient(offer);
    const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
    const auth = { type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" };
    await send({ ...auth, pagedSessions: true });

    type Page = { importedSessions: { id: string }[]; next: object | null };
    const hello = await client.waitForMessage((m) => m.type === "hello");
    expect(JSON.stringify(hello).length).toBeLessThan(48 * 1024);
    let seq = 0;
    const get = async (path: string) => {
      const id = `rpc-${(seq += 1)}`;
      await send({ type: "rpc_request", id, method: "GET", path });
      return (await client.waitForMessage((m) => m.id === id)) as { status: number; body: unknown };
    };
    const ids = (hello.importedSessions as { id: string }[]).map((s) => s.id);
    let next = hello.nextSessions as Record<string, string> | null;
    while (next) {
      const page = (await get(`/api/sessions/page?${new URLSearchParams(next)}`)).body as Page;
      ids.push(...page.importedSessions.map((s) => s.id));
      next = page.next as never;
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThan(400);
    expect(ids[0]).toBe("sess-0");
    expect((await get("/api/sessions/page?chats=x")).status).toBe(400);

    await daemon.archiveSession("sess-3");
    const update = await client.waitForMessage((m) => m.type === "sessions_updated");
    expect(update).not.toHaveProperty("importedSessions");
    expect(update.changedSessions).toMatchObject([{ id: "sess-3", archivedAt: expect.any(String) }]);

    const chat = "/api/chat/sessions/chat-long";
    const { session } = (await get(chat)).body as { session: { messages: { id: string }[] } };
    const first = session.messages[0]!.id;
    expect(session).toMatchObject({ hasOlderMessages: true });
    const older = (await get(`${chat}/older-messages?before=${first}`)).body as typeof session;
    expect(older.messages.at(-1)!.id).toBe(`m${Number(first.slice(1)) - 1}`);
    expect((await get(`${chat}/older-messages?before=nope`)).status).toBe(404);
    expect((await get("/api/chat/sessions/none/older-messages?before=m1")).status).toBe(404);
  }, 20_000);

  it("makes a worktree workspace from a paired device and removes it again", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-remote-worktree-"));
    tempDirs.push(root);
    const repo = join(root, "shop");
    await mkdir(repo, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: repo,
      });
    git("init", "-q", "-b", "main");
    await writeFile(join(repo, "cart.ts"), "export const total = 0;\n");
    git("add", ".");
    git("commit", "-qm", "test: add cart");

    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    daemon = await startDaemon({
      homeDir: join(root, "home"),
      config: {
        host: "127.0.0.1",
        port: 0,
        relayUrl: `ws://${relay.host}:${relay.port}/relay`,
      },
      scannerRoots: {
        claudeDir: join(root, "claude"),
        codexDir: join(root, "codex"),
        geminiDir: join(root, "gemini"),
      },
      autoDiscoverDefaultAccounts: false,
    });
    const offer = parsePairingUri(daemon.createPairingOffer().uri);
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
    const client = await connectEncryptedClient(offer);
    const send = (frame: unknown) => client.channel.send(JSON.stringify(frame));
    await send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
    await client.waitForMessage((m) => m.type === "auth_ok");

    let seq = 0;
    const rpc = async (method: string, path: string, body?: unknown) => {
      const id = `rpc-${(seq += 1)}`;
      await send({ type: "rpc_request", id, method, path, body });
      const res = await client.waitForMessage((m) => m.type === "rpc_response" && m.id === id, 15_000);
      return res as unknown as { status: number; body: any };
    };

    const opened = await rpc("POST", "/api/workspaces", { cwd: repo });
    expect(opened.status).toBe(201);
    const made = await rpc("POST", `/api/workspaces/${opened.body.workspace.id}/worktrees`, {
      branch: { kind: "new", name: "from-phone" },
    });
    expect(made.status).toBe(201);
    expect(made.body.workspace.git).toMatchObject({ branch: "from-phone", linked: true });
    const folder: string = made.body.workspace.cwd;
    expect((await stat(folder)).isDirectory()).toBe(true);

    const removed = await rpc("POST", `/api/workspaces/${made.body.workspace.id}/archive`);
    expect(removed.status).toBe(200);
    await expect(stat(folder)).rejects.toThrow();
  }, 30_000);

  it("tells a paired phone what happened while its app is closed, until it is revoked", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-e2ee-push-"));
    tempDirs.push(homeDir);
    const pushed: PushMessage[] = [];
    relay = await startRelay({
      port: 0,
      log: () => {},
      pushSender: { send: async (push) => (pushed.push(push), "sent") },
    });
    daemon = await startDaemon({
      homeDir,
      config: { port: 0, relayUrl: `ws://${relay.host}:${relay.port}/relay` },
      pushUrl: `http://${relay.host}:${relay.port}/push`,
    });

    const pair = async (deviceName: string) => {
      const offerRes = daemon!.createPairingOffer();
      await waitUntil(() => daemon!.getRelayStatus().status === "connected");
      const offer = parsePairingUri(offerRes.uri);
      const client = await connectEncryptedClient(offer);
      await client.channel.send(
        JSON.stringify({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName }),
      );
      const { device } = (await client.waitForMessage((m) => m.type === "auth_ok")) as {
        device: { id: string };
      };
      let calls = 0;
      const rpc = async (method: string, path: string, body?: unknown) => {
        const id = `${deviceName}-${(calls += 1)}`;
        await client.channel.send(JSON.stringify({ type: "rpc_request", id, method, path, body }));
        const res = await client.waitForMessage((m) => m.type === "rpc_response" && m.id === id);
        return { status: res.status as number, body: res.body as Record<string, unknown> };
      };
      const key = randomBytes(32).toString("base64");
      const read = (push: PushMessage) => {
        const raw = Buffer.from(push.data, "base64");
        const open = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64"), raw.subarray(0, 12));
        open.setAAD(Buffer.from("gomsoon-push-v1"));
        open.setAuthTag(raw.subarray(-16));
        const text = Buffer.concat([open.update(raw.subarray(12, -16)), open.final()]).toString();
        return JSON.parse(text) as Record<string, unknown>;
      };
      return { client, deviceId: device.id, rpc, key, read };
    };
    const one = await pair("Phone one");
    const two = await pair("Phone two");

    expect((await one.rpc("GET", "/api/push")).body).toMatchObject({
      preferences: { enabled: false, failed: true, finished: false },
    });
    expect((await one.rpc("PUT", "/api/push", { token: "x", key: one.key })).status).toBe(400);
    expect((await one.rpc("PATCH", "/api/push", { enabled: true })).status).toBe(400);
    expect((await one.rpc("POST", "/api/push/other")).status).toBe(404);
    // What the Mac itself notifies about stays out of a phone's reach.
    expect((await one.rpc("POST", "/api/notifications/test")).status).toBe(403);

    const tokenOne = "token-of-phone-one:0001";
    const on = await one.rpc("PUT", "/api/push", { token: tokenOne, key: one.key });
    expect(on.body).toMatchObject({ preferences: { enabled: true } });
    await two.rpc("PUT", "/api/push", { token: "token-of-phone-two:0002", key: two.key });
    await two.rpc("PATCH", "/api/push", { failed: false });
    expect((await one.rpc("GET", "/api/push")).body).toMatchObject({ preferences: { failed: true } });

    expect((await one.rpc("POST", "/api/push/test")).body).toEqual({ sent: true });
    expect(pushed.map((push) => push.token)).toEqual([tokenOne]);
    expect(one.read(pushed[0]!)).toMatchObject({
      type: "show",
      kind: "test",
      body: "Notifications work on this phone.",
    });

    one.client.channel.close(1000, "app closed");
    await daemon.revokePairedDevice(one.deviceId);
    await waitUntil(() => pushed.length === 2);
    expect(one.read(pushed[1]!)).toEqual({ type: "unpair" });
    expect(await readFile(join(homeDir, "push-devices.json"), "utf8")).not.toContain(tokenOne);

    await daemon.rotateRelayRoute();
    await waitUntil(() => pushed.length === 3);
    expect(two.read(pushed[2]!)).toEqual({ type: "unpair" });
  });

  it("does not restart the relay from a config write that is still queued at shutdown", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-close-"));
    tempDirs.push(homeDir);
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0 },
      defaultRelayUrl: `ws://${relay.host}:${relay.port}/relay`,
    });
    daemon.createPairingOffer();
    const closingDaemon = daemon;
    daemon = undefined;
    const write = closingDaemon.updateConfig({
      relayUrl: `ws://${relay.host}:${relay.port}/relay`,
    });
    await Promise.all([write, closingDaemon.close()]);
    expect(closingDaemon.getRelayStatus().status).toBe("disabled");
  });

  it("rejects non-local Host/Origin on relay & pairing HTTP endpoints", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-http-"));
    tempDirs.push(homeDir);
    daemon = await startDaemon({ homeDir, config: { host: "127.0.0.1", port: 0 } });
    const base = `http://127.0.0.1:${daemon.port}`;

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

  it("uses the default relay, and only while a device is paired or a pairing offer is open", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-default-"));
    tempDirs.push(homeDir);
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const defaultRelayUrl = `ws://${relay.host}:${relay.port}/relay`;
    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0 },
      defaultRelayUrl,
    });
    const status = () => daemon!.getRelayStatus().status;
    expect(daemon.getRelayStatus()).toMatchObject({ status: "disabled", relayUrl: defaultRelayUrl });

    // The HTTP response already reports the connection the offer started.
    const res = await fetch(`http://127.0.0.1:${daemon.port}/api/pairing/offer`, {
      method: "POST",
      body: JSON.stringify({ ttlMs: 500 }),
    });
    const body = (await res.json()) as { offer: { relayUrl: string }; relayStatus: { status: string } };
    expect(body.offer.relayUrl).toBe(defaultRelayUrl);
    expect(body.relayStatus.status).not.toBe("disabled");
    await waitUntil(() => status() === "connected");
    await waitUntil(() => status() === "disabled");

    const offer = daemon.createPairingOffer({ ttlMs: 1000 }).offer;
    await waitUntil(() => status() === "connected");
    const phone = await connectEncryptedClient(offer);
    await phone.channel.send(
      JSON.stringify({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" }),
    );
    const { device } = (await phone.waitForMessage((m) => m.type === "auth_ok")) as {
      device: { id: string };
    };
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(status()).toBe("connected");

    await daemon.revokePairedDevice(device.id);
    expect(status()).toBe("disabled");
  }, 20_000);

  it("reports the same relay address whether the relay is off or on", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-shown-"));
    tempDirs.push(homeDir);
    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0, relayUrl: `http://${relay.host}:${relay.port}` },
    });
    const normalized = `ws://${relay.host}:${relay.port}/relay`;
    expect(daemon.getRelayStatus()).toMatchObject({ status: "disabled", relayUrl: normalized });
    daemon.createPairingOffer({ ttlMs: 500 });
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
    expect(daemon.getRelayStatus().relayUrl).toBe(normalized);
    await waitUntil(() => daemon!.getRelayStatus().status === "disabled");
    expect(daemon.getRelayStatus().relayUrl).toBe(normalized);
  });

  it("automatically reconnects after the relay server restarts, without pairing again", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-drop-"));
    tempDirs.push(homeDir);

    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayPort = relay.port;
    const relayUrl = `ws://${relay.host}:${relayPort}/relay`;

    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0, relayUrl },
    });

    const offer = parsePairingUri(daemon.createPairingOffer().uri);
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
    const target = {
      relayUrl: offer.relayUrl,
      routeId: offer.routeId,
      daemonPublicKey: offer.daemonPublicKey,
    };
    const paired = await connectEncryptedClient(target);
    await paired.channel.send(
      JSON.stringify({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" }),
    );
    const { deviceToken } = (await paired.waitForMessage((m) => m.type === "auth_ok")) as {
      deviceToken: string;
    };

    // The relay restarts, as it does on every deploy
    await relay.close();
    relay = undefined;
    expect((await paired.closedPromise).code).toBe(1012);
    await waitUntil(() => daemon!.getRelayStatus().status !== "connected");

    relay = await startRelay({ host: "127.0.0.1", port: relayPort });
    await waitUntil(() => daemon!.getRelayStatus().status === "connected", 10_000);

    const again = await connectEncryptedClient(target);
    await again.channel.send(JSON.stringify({ type: "device_auth", deviceToken }));
    const authOk = await again.waitForMessage((m) => m.type === "auth_ok");
    expect(authOk.type).toBe("auth_ok");
    again.channel.close();
  }, 20_000);

  it("rotates relay route on POST /api/relay/rotate-route, disconnects active clients, and revokes old devices", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-rotate-"));
    tempDirs.push(homeDir);

    relay = await startRelay({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://${relay.host}:${relay.port}/relay`;
    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0, relayUrl },
    });

    const oldRouteId = daemon.getRelayStatus().routeId;
    const offerRes = daemon.createPairingOffer({ rotate: true });
    await waitUntil(() => daemon!.getRelayStatus().status === "connected");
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
    // With every device revoked the Mac leaves the relay.
    expect(daemon.getRelayStatus().status).toBe("disabled");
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
      daemon.createPairingOffer();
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
