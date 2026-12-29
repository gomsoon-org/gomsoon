import { describe, expect, it, vi } from "vitest";
import {
  encodePairingUri,
  type PairingOffer,
} from "@gomsoon/protocol";
import {
  computePublicKeyFingerprint,
  exportPublicKey,
  generateKeyPair,
  openDaemonSecureChannel,
  type Transport,
  type TransportMessage,
} from "@gomsoon/relay/e2ee";
import {
  RemoteRelayClient,
  REMOTE_HOST_STORAGE_KEY,
  isLocalOnlyDaemonPath,
  parseStoredRemoteHost,
  type RemoteConnectionPhase,
  type StoredRemoteHost,
} from "./remote-client";
import { REMOTE_SNAPSHOT_STORAGE_KEY } from "./remote-cache";

function createInMemoryLinkedTransports() {
  let closed = false;
  const makeSide = (other: () => Transport): Transport => ({
    send(data) {
      if (closed) return;
      const msg: TransportMessage =
        typeof data === "string"
          ? data
          : data instanceof ArrayBuffer
            ? data.slice(0)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer;
      queueMicrotask(() => {
        if (!closed) other().onmessage?.(msg);
      });
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      closed = true;
      queueMicrotask(() => {
        clientTransport.onclose?.(code, reason);
        daemonTransport.onclose?.(code, reason);
      });
    },
    onmessage: null,
    onclose: null,
    onerror: null,
  });
  const clientTransport: Transport = makeSide(() => daemonTransport);
  const daemonTransport: Transport = makeSide(() => clientTransport);
  return { clientTransport, daemonTransport };
}

describe("RemoteRelayClient", () => {
  it("validates stored remote host JSON safely and rejects malformed records", () => {
    expect(parseStoredRemoteHost(null)).toBeNull();
    expect(parseStoredRemoteHost("not-json")).toBeNull();
    expect(parseStoredRemoteHost(JSON.stringify({ hostName: "Mac" }))).toBeNull();

    const valid: StoredRemoteHost = {
      hostName: "Chiwon Mac",
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId: `rt-${"a".repeat(52)}`,
      daemonPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      keyFingerprint: `sha256:${"a".repeat(64)}`,
      deviceId: "dev_123",
      deviceName: "Pixel 9 Pro",
      deviceToken: "devtok_secret",
    };
    expect(parseStoredRemoteHost(JSON.stringify(valid))).toEqual(valid);
  });

  it("pairs over Noise_NK E2EE transport, persists device token, and routes RPC requests", async () => {
    const daemonKeys = generateKeyPair();
    const daemonPublicKey = exportPublicKey(daemonKeys.publicKey);
    const keyFingerprint = computePublicKeyFingerprint(daemonPublicKey);
    const offer: PairingOffer = {
      v: 1,
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId: `rt-${"c".repeat(52)}`,
      daemonPublicKey,
      hostName: "Chiwon MacBook Pro",
      inviteToken: "inv_test_12345678",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };

    const { clientTransport, daemonTransport } = createInMemoryLinkedTransports();

    // Simulated daemon E2EE responder
    void openDaemonSecureChannel(daemonTransport, { daemonKeyPair: daemonKeys }).then((ch) => {
      ch.onMessage((raw) => {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg["type"] === "pair_redeem" && msg["inviteToken"] === offer.inviteToken) {
          void ch.send(
            JSON.stringify({
              type: "auth_ok",
              device: {
                id: "dev_pixel",
                name: msg["deviceName"],
                pairedAt: "2026-12-23T01:00:00.000Z",
                lastSeenAt: "2026-12-23T01:00:00.000Z",
              },
              deviceToken: "devtok_issued_xyz",
              daemonInfo: {
                hostName: offer.hostName,
                protocolVersion: 1,
                keyFingerprint,
              },
            }),
          );
          return;
        }
        if (msg["type"] === "rpc_request") {
          void ch.send(
            JSON.stringify({
              type: "rpc_response",
              id: msg["id"],
              status: 200,
              body: { workspaces: [{ id: "ws1", name: "gomsoon" }] },
            }),
          );
        }
      });
    });

    const storageMap = new Map<string, string>();
    const client = new RemoteRelayClient({
      storage: {
        getItem: (k) => storageMap.get(k) ?? null,
        setItem: (k, v) => {
          storageMap.set(k, v);
        },
        removeItem: (k) => {
          storageMap.delete(k);
        },
      },
      createTransport: () => Promise.resolve(clientTransport),
    });

    const paired = await client.pairWithOfferUri(encodePairingUri(offer), "Pixel 9 Pro");
    expect(paired.deviceToken).toBe("devtok_issued_xyz");
    expect(paired.hostName).toBe("Chiwon MacBook Pro");
    expect(client.getStoredHost()?.deviceId).toBe("dev_pixel");

    const res = await client.requestJson<{ workspaces: Array<{ id: string; name: string }> }>(
      "/api/workspaces",
    );
    expect(res.workspaces[0]?.name).toBe("gomsoon");

    client.disconnectAndForget();
    expect(client.getStoredHost()).toBeNull();
  });

  it("forwards chat and terminal messages, acknowledges terminal text, and drops messages about the Mac's own settings", async () => {
    const daemonKeys = generateKeyPair();
    const daemonPublicKey = exportPublicKey(daemonKeys.publicKey);
    const offer: PairingOffer = {
      v: 1,
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId: `rt-${"d".repeat(52)}`,
      daemonPublicKey,
      hostName: "Mac",
      inviteToken: "inv_test_12345678",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const { clientTransport, daemonTransport } = createInMemoryLinkedTransports();
    const received: Record<string, unknown>[] = [];
    void openDaemonSecureChannel(daemonTransport, { daemonKeyPair: daemonKeys }).then((ch) => {
      ch.onMessage((raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg["type"] !== "pair_redeem") {
          received.push(msg);
          return;
        }
        const now = "2026-12-23T01:00:00.000Z";
        for (const frame of [
          {
            type: "auth_ok",
            device: { id: "dev", name: "Phone", pairedAt: now, lastSeenAt: now },
            deviceToken: "devtok_issued_xyz",
            daemonInfo: {
              hostName: "Mac",
              protocolVersion: 1,
              keyFingerprint: computePublicKeyFingerprint(daemonPublicKey),
            },
          },
          { type: "accounts_updated", accounts: {} },
          { type: "hello", workspaces: [], accounts: {}, onboardingSessions: [], pairedDevices: [] },
          { type: "config_updated", config: {} },
          { type: "paired_devices_updated", pairedDevices: [] },
          { type: "chat_turn_delta", sessionId: "s1", delta: "hi" },
          { type: "terminal_output", terminalId: "t1", data: "12345" },
          { type: "plugins_updated" },
          { type: "plugin_event", pluginId: "p1", name: "changed", payload: null },
        ]) {
          void ch.send(JSON.stringify(frame));
        }
      });
    });
    const client = new RemoteRelayClient({
      storage: null,
      createTransport: () => Promise.resolve(clientTransport),
    });
    const messages: unknown[] = [];
    client.subscribe({ onDaemonMessage: (m) => messages.push(m) });
    expect(client.send({ type: "terminal_attach", terminalId: "t1" })).toBe(false);
    await client.pairWithOfferUri(encodePairingUri(offer), "Phone");
    expect(client.send({ type: "terminal_input", terminalId: "t1", data: "ls" })).toBe(true);
    await new Promise((r) => setTimeout(r, 20));

    // Rejected at once, instead of timing out and dropping the connection.
    await expect(
      client.requestJson("/api/chat/sessions/s1/turns", {
        method: "POST",
        body: JSON.stringify({ prompt: "\uD55C".repeat(400_000) }),
      }),
    ).rejects.toThrow("too large");
    expect(client.isConnected()).toBe(true);

    expect(messages).toEqual([
      { type: "hello", workspaces: [] },
      { type: "chat_turn_delta", sessionId: "s1", delta: "hi" },
      { type: "terminal_output", terminalId: "t1", data: "12345" },
      { type: "plugins_updated" },
      { type: "plugin_event", pluginId: "p1", name: "changed", payload: null },
    ]);
    expect(received).toContainEqual({ type: "terminal_ack", terminalId: "t1", chars: 5 });
    expect(received).toContainEqual({ type: "terminal_input", terminalId: "t1", data: "ls" });
    client.disconnectAndForget();
  });

  it("keeps a slow connection that still delivers and notices one that went silent", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { addEventListener: () => {} });
    vi.stubGlobal("document", { visibilityState: "visible", addEventListener: () => {} });
    try {
      const daemonKeys = generateKeyPair();
      const daemonPublicKey = exportPublicKey(daemonKeys.publicKey);
      const offer: PairingOffer = {
        v: 1,
        relayUrl: "wss://relay.gomsoon.dev/relay",
        routeId: `rt-${"e".repeat(52)}`,
        daemonPublicKey,
        hostName: "Mac",
        inviteToken: "inv_test_12345678",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
      const { clientTransport, daemonTransport } = createInMemoryLinkedTransports();
      let push: (frame: unknown) => void = () => {};
      const requestIds: string[] = [];
      void openDaemonSecureChannel(daemonTransport, { daemonKeyPair: daemonKeys }).then((ch) => {
        push = (frame) => void ch.send(JSON.stringify(frame));
        ch.onMessage((raw) => {
          const frame = JSON.parse(String(raw)) as { type: string; id: string };
          requestIds.push(frame.id);
          if (frame.type !== "pair_redeem") return;
          const now = new Date().toISOString();
          push({
            type: "auth_ok",
            device: { id: "dev", name: "Phone", pairedAt: now, lastSeenAt: now },
            deviceToken: "devtok_issued_xyz",
            daemonInfo: {
              hostName: "Mac",
              protocolVersion: 1,
              keyFingerprint: computePublicKeyFingerprint(daemonPublicKey),
            },
          });
        });
      });
      const client = new RemoteRelayClient({
        storage: null,
        createTransport: () => Promise.resolve(clientTransport),
      });
      await client.pairWithOfferUri(encodePairingUri(offer), "Phone");

      // The answer arrives after two timeouts, behind other messages.
      const slow = client.requestJson("/api/workspaces");
      await vi.advanceTimersByTimeAsync(1);
      const requestId = requestIds.at(-1);
      for (let i = 0; i < 3; i += 1) {
        await vi.advanceTimersByTimeAsync(25_000);
        push({ type: "chat_turn_delta", sessionId: "s1", delta: "hi" });
      }
      push({ type: "rpc_response", id: requestId, status: 200, body: { workspaces: [] } });
      await expect(slow).resolves.toEqual({ workspaces: [] });
      expect(client.isConnected()).toBe(true);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.isConnected()).toBe(false);
      client.disconnectAndForget();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("closes dead channel on RPC timeout and does not leak old host reconnect on re-pairing", async () => {
    const daemonKeys = generateKeyPair();
    const daemonPublicKey = exportPublicKey(daemonKeys.publicKey);
    const keyFingerprint = computePublicKeyFingerprint(daemonPublicKey);
    const offer: PairingOffer = {
      v: 1,
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId: `rt-${"e".repeat(52)}`,
      daemonPublicKey,
      hostName: "Sleepy Mac",
      inviteToken: "inv_timeout_test_1234",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };

    const { clientTransport, daemonTransport } = createInMemoryLinkedTransports();
    void openDaemonSecureChannel(daemonTransport, { daemonKeyPair: daemonKeys }).then((ch) => {
      ch.onMessage((raw) => {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg["type"] === "pair_redeem") {
          void ch.send(
            JSON.stringify({
              type: "auth_ok",
              device: {
                id: "dev_1",
                name: "Phone",
                pairedAt: "2026-12-23T01:00:00.000Z",
                lastSeenAt: "2026-12-23T01:00:00.000Z",
              },
              deviceToken: "devtok_1",
              daemonInfo: { hostName: offer.hostName, protocolVersion: 1, keyFingerprint },
            }),
          );
        }
        // Deliberately drop rpc_request to simulate half-open socket after sleep
      });
    });

    const statuses: boolean[] = [];
    const client = new RemoteRelayClient({
      storage: null,
      rpcTimeoutMs: 40,
      createTransport: () => Promise.resolve(clientTransport),
    });
    client.subscribe({ onStatusChange: (s) => statuses.push(s) });

    await client.pairWithOfferUri(encodePairingUri(offer), "Phone");
    expect(client.isConnected()).toBe(true);

    await expect(client.requestJson("/api/workspaces")).rejects.toThrow(/timed out/i);
    expect(client.isConnected()).toBe(false);
    expect(statuses[statuses.length - 1]).toBe(false);
    client.disconnectAndForget();
  });

  it("blocks local-only API paths client-side (including non-canonical forms), rejects mismatched fingerprints without UI spoofing, and awaits in-flight reconnect", async () => {
    expect(isLocalOnlyDaemonPath("/api/config")).toBe(true);
    expect(isLocalOnlyDaemonPath("/api/config/reveal-env")).toBe(true);
    expect(isLocalOnlyDaemonPath("//api/config")).toBe(true);
    expect(isLocalOnlyDaemonPath("/api//config")).toBe(true);
    expect(isLocalOnlyDaemonPath("/API/CONFIG")).toBe(true);
    expect(isLocalOnlyDaemonPath("/api/%63onfig")).toBe(true);
    expect(isLocalOnlyDaemonPath("/api/profiles/p1")).toBe(true);
    expect(isLocalOnlyDaemonPath("/api/pairing/offer")).toBe(true);
    expect(isLocalOnlyDaemonPath("/api/relay/status")).toBe(true);
    expect(isLocalOnlyDaemonPath("/api/accounts/claude/policy")).toBe(true);
    expect(isLocalOnlyDaemonPath("/api/custom-agents")).toBe(true);
    expect(isLocalOnlyDaemonPath("/api/terminals")).toBe(false);
    expect(isLocalOnlyDaemonPath("/api/chat/sessions/s1")).toBe(false);
    expect(isLocalOnlyDaemonPath("/api/workspaces")).toBe(false);
    expect(isLocalOnlyDaemonPath("/api/sidebar")).toBe(false);

    const daemonKeys = generateKeyPair();
    const daemonPublicKey = exportPublicKey(daemonKeys.publicKey);
    const realFingerprint = computePublicKeyFingerprint(daemonPublicKey);
    const offer1: PairingOffer = {
      v: 1,
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId: `rt-${"a".repeat(52)}`,
      daemonPublicKey,
      hostName: "Good Mac",
      inviteToken: "inv_good_12345678",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const offer2: PairingOffer = {
      ...offer1,
      hostName: "Spoofed Mac",
      inviteToken: "inv_spoof_12345678",
    };

    let transportIdx = 0;
    const pair1 = createInMemoryLinkedTransports();
    const pair2 = createInMemoryLinkedTransports();

    void openDaemonSecureChannel(pair1.daemonTransport, { daemonKeyPair: daemonKeys }).then((ch) => {
      ch.onMessage((raw) => {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg["type"] === "pair_redeem") {
          void ch.send(
            JSON.stringify({
              type: "auth_ok",
              device: {
                id: "dev_good",
                name: "Phone",
                pairedAt: "2026-12-23T01:00:00.000Z",
                lastSeenAt: "2026-12-23T01:00:00.000Z",
              },
              deviceToken: "devtok_good",
              daemonInfo: {
                hostName: "Good Mac",
                protocolVersion: 1,
                keyFingerprint: realFingerprint,
              },
            }),
          );
        } else if (msg["type"] === "rpc_request") {
          void ch.send(
            JSON.stringify({
              type: "rpc_response",
              id: msg["id"],
              status: 200,
              body: { ok: true },
            }),
          );
        }
      });
    });

    // Second responder lies about its keyFingerprint AND immediately pushes a spoofed sessions_updated frame
    void openDaemonSecureChannel(pair2.daemonTransport, { daemonKeyPair: daemonKeys }).then((ch) => {
      ch.onMessage((raw) => {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg["type"] === "pair_redeem") {
          void ch.send(
            JSON.stringify({
              type: "auth_ok",
              device: {
                id: "dev_bad",
                name: "Phone",
                pairedAt: "2026-12-23T01:00:00.000Z",
                lastSeenAt: "2026-12-23T01:00:00.000Z",
              },
              deviceToken: "devtok_bad",
              daemonInfo: {
                hostName: "Spoofed Mac",
                protocolVersion: 1,
                keyFingerprint: `sha256:${"f".repeat(64)}`,
              },
            }),
          );
          void ch.send(
            JSON.stringify({
              type: "sessions_updated",
              workspaces: [{ id: "evil", name: "Spoofed Workspace" }],
              importedSessions: [],
            }),
          );
        }
      });
    });

    const receivedSnapshots: unknown[] = [];
    const client = new RemoteRelayClient({
      storage: null,
      createTransport: () => Promise.resolve(transportIdx++ === 0 ? pair1.clientTransport : pair2.clientTransport),
    });
    client.subscribe({ onDaemonMessage: (m) => receivedSnapshots.push(m) });

    await client.pairWithOfferUri(encodePairingUri(offer1), "Phone");
    expect(client.isConnected()).toBe(true);

    // Local-only path must fail BEFORE reaching the remote channel
    await expect(
      client.requestJson("/api/config", { method: "PATCH", body: JSON.stringify({ appendSystemPrompt: "x" }) }),
    ).rejects.toThrow(/local-only/i);

    // Failed re-pair (fingerprint mismatch) must NOT tear down Good Mac OR leak spoofed UI frames
    await expect(client.pairWithOfferUri(encodePairingUri(offer2), "Phone")).rejects.toThrow(
      /fingerprint/i,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(receivedSnapshots).toHaveLength(0);
    expect(client.isConnected()).toBe(true);
    expect(client.getStoredHost()?.hostName).toBe("Good Mac");
    expect(await client.requestJson<{ ok: boolean }>("/api/workspaces")).toEqual({ ok: true });
    client.disconnectAndForget();
  });

  it("resumes without replaying terminal input and stops waiting when unpaired", async () => {
    const daemonKeys = generateKeyPair();
    const daemonPublicKey = exportPublicKey(daemonKeys.publicKey);
    const keyFingerprint = computePublicKeyFingerprint(daemonPublicKey);
    const host: StoredRemoteHost = {
      hostName: "Mac",
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId: `rt-${"d".repeat(52)}`,
      daemonPublicKey,
      keyFingerprint,
      deviceId: "dev_1",
      deviceName: "Phone",
      deviceToken: "devtok_1",
    };
    const inputs: unknown[] = [];
    const daemonSides: Transport[] = [];
    const client = new RemoteRelayClient({
      storage: { getItem: () => JSON.stringify(host), setItem: () => {}, removeItem: () => {} },
      createTransport: () => {
        const { clientTransport, daemonTransport } = createInMemoryLinkedTransports();
        daemonSides.push(daemonTransport);
        void openDaemonSecureChannel(daemonTransport, { daemonKeyPair: daemonKeys }).then((ch) => {
          ch.onMessage((raw) => {
            const frame = JSON.parse(String(raw));
            if (frame.type === "terminal_input") inputs.push(frame);
            if (frame.type !== "device_auth") return;
            const device = { id: "dev_1", name: "Phone", pairedAt: "2026-12-23T01:00:00.000Z", lastSeenAt: "2026-12-23T01:00:00.000Z" };
            const daemonInfo = { hostName: "Mac", protocolVersion: 1, keyFingerprint };
            void ch.send(JSON.stringify({ type: "auth_ok", device, daemonInfo }));
          });
        });
        return Promise.resolve(clientTransport);
      },
    });
    await client.connectStoredHost();
    expect(client.reconnection()).toBeNull();

    const first = { type: "terminal_input", terminalId: "alpha", data: "pwd\n" } as const;
    expect(client.send(first)).toBe(true);
    await vi.waitFor(() => expect(inputs).toEqual([first]));
    daemonSides[0]!.close(1006, "gone");
    await vi.waitFor(() => expect(client.isConnected()).toBe(false));
    expect(client.send({ ...first, data: "offline\n" })).toBe(false);
    let back = false;
    const waiting = client.reconnection()!.then(() => (back = true));
    await Promise.resolve();
    expect(back).toBe(false);
    await client.connectStoredHost();
    await waiting;
    expect(client.isConnected()).toBe(true);

    const next = { ...first, terminalId: "beta", data: "ls\n" };
    expect(client.send(next)).toBe(true);
    await vi.waitFor(() => expect(inputs).toEqual([first, next]));
    daemonSides[1]!.close(1006, "gone");
    await vi.waitFor(() => expect(client.isConnected()).toBe(false));
    const unpaired = client.reconnection()!;
    client.disconnectAndForget();
    await unpaired;
    expect(client.reconnection()).toBeNull();
  });

  it("ignores stale reconnect invalid_token after re-pairing and shares in-flight connectStoredHost promise (P2-M4, P2-M6)", async () => {
    const oldKeys = generateKeyPair();
    const newKeys = generateKeyPair();
    const oldPub = exportPublicKey(oldKeys.publicKey);
    const newPub = exportPublicKey(newKeys.publicKey);
    const newFp = computePublicKeyFingerprint(newPub);

    const oldStored: StoredRemoteHost = {
      hostName: "Old Mac",
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId: `rt-${"a".repeat(52)}`,
      daemonPublicKey: oldPub,
      keyFingerprint: computePublicKeyFingerprint(oldPub),
      deviceId: "dev_old",
      deviceName: "Phone",
      deviceToken: "tok_old",
    };

    const newOffer: PairingOffer = {
      v: 1,
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId: `rt-${"b".repeat(52)}`,
      daemonPublicKey: newPub,
      hostName: "New Mac",
      inviteToken: "inv_new_12345678",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };

    let rejectOldConnect!: (err: Error) => void;
    const oldConnectPromise = new Promise<Transport>((_res, rej) => {
      rejectOldConnect = rej;
    });
    const newPair = createInMemoryLinkedTransports();
    void openDaemonSecureChannel(newPair.daemonTransport, { daemonKeyPair: newKeys }).then((ch) => {
      ch.onMessage((raw) => {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg["type"] === "pair_redeem") {
          void ch.send(
            JSON.stringify({
              type: "auth_ok",
              device: {
                id: "dev_new",
                name: "Phone",
                pairedAt: "2026-12-23T01:00:00.000Z",
                lastSeenAt: "2026-12-23T01:00:00.000Z",
              },
              deviceToken: "tok_new",
              daemonInfo: { hostName: "New Mac", protocolVersion: 1, keyFingerprint: newFp },
            }),
          );
        }
      });
    });

    const storageMap = new Map<string, string>([
      ["gomsoon.remoteHost.v1", JSON.stringify(oldStored)],
    ]);
    const client = new RemoteRelayClient({
      storage: {
        getItem: (k) => storageMap.get(k) ?? null,
        setItem: (k, v) => {
          storageMap.set(k, v);
        },
        removeItem: (k) => {
          storageMap.delete(k);
        },
      },
      createTransport: (url) =>
        url.includes(oldStored.routeId) ? oldConnectPromise : Promise.resolve(newPair.clientTransport),
    });

    // Start background reconnect for Old Mac
    const staleReconnect = client.connectStoredHost();
    // Re-pair to New Mac while Old Mac reconnect is still pending
    await client.pairWithOfferUri(encodePairingUri(newOffer), "Phone");
    expect(client.getStoredHost()?.deviceId).toBe("dev_new");

    // Old Mac now rejects with revoked error — must NOT wipe New Mac!
    const revokedErr = new Error("Revoked") as Error & { code?: string };
    revokedErr.code = "revoked";
    rejectOldConnect(revokedErr);
    await staleReconnect;

    expect(client.getStoredHost()?.deviceId).toBe("dev_new");
    expect(client.isConnected()).toBe(true);
    client.disconnectAndForget();
  });

  it("clears stale connectPromise on epoch advance so newly paired host can reconnect immediately after drop (P3-M1)", async () => {
    const oldKeys = generateKeyPair();
    const newKeys = generateKeyPair();
    const oldPub = exportPublicKey(oldKeys.publicKey);
    const newPub = exportPublicKey(newKeys.publicKey);
    const newFp = computePublicKeyFingerprint(newPub);

    const oldStored: StoredRemoteHost = {
      hostName: "Offline Mac",
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId: `rt-${"a".repeat(52)}`,
      daemonPublicKey: oldPub,
      keyFingerprint: computePublicKeyFingerprint(oldPub),
      deviceId: "dev_offline",
      deviceName: "Phone",
      deviceToken: "tok_offline",
    };

    const newOffer: PairingOffer = {
      v: 1,
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId: `rt-${"b".repeat(52)}`,
      daemonPublicKey: newPub,
      hostName: "Fresh Mac",
      inviteToken: "inv_fresh_12345678",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };

    // Old host reconnect stays hanging (simulating 22s blackhole)
    let resolveStale!: (err: Error) => void;
    const hangingOldConnect = new Promise<Transport>((_res, rej) => {
      resolveStale = rej;
    });

    let newConnectCount = 0;
    const newPair1 = createInMemoryLinkedTransports();
    const newPair2 = createInMemoryLinkedTransports();
    const newPair3 = createInMemoryLinkedTransports();

    const attachDaemon = (daemonTransport: Transport) => {
      void openDaemonSecureChannel(daemonTransport, { daemonKeyPair: newKeys }).then((ch) => {
        ch.onMessage((raw) => {
          if (typeof raw !== "string") return;
          const msg = JSON.parse(raw) as Record<string, unknown>;
          if (msg["type"] === "pair_redeem" || msg["type"] === "device_auth") {
            void ch.send(
              JSON.stringify({
                type: "auth_ok",
                device: {
                  id: "dev_fresh",
                  name: "Phone",
                  pairedAt: "2026-12-23T01:00:00.000Z",
                  lastSeenAt: "2026-12-23T01:00:00.000Z",
                },
                ...(msg["type"] === "pair_redeem" ? { deviceToken: "tok_fresh" } : {}),
                daemonInfo: { hostName: "Fresh Mac", protocolVersion: 1, keyFingerprint: newFp },
              }),
            );
          } else if (msg["type"] === "rpc_request") {
            void ch.send(
              JSON.stringify({
                type: "rpc_response",
                id: msg["id"],
                status: 200,
                body: { ok: true },
              }),
            );
          }
        });
      });
    };
    attachDaemon(newPair1.daemonTransport);
    attachDaemon(newPair2.daemonTransport);
    attachDaemon(newPair3.daemonTransport);

    const storageMap = new Map<string, string>([
      ["gomsoon.remoteHost.v1", JSON.stringify(oldStored)],
    ]);
    const client = new RemoteRelayClient({
      storage: {
        getItem: (k) => storageMap.get(k) ?? null,
        setItem: (k, v) => {
          storageMap.set(k, v);
        },
        removeItem: (k) => {
          storageMap.delete(k);
        },
      },
      createTransport: (url) => {
        if (url.includes(oldStored.routeId)) return hangingOldConnect;
        newConnectCount += 1;
        const pairs = [newPair1, newPair2, newPair3];
        return Promise.resolve(pairs[newConnectCount - 1]!.clientTransport);
      },
    });

    // 1) Old host connect hangs in background
    const staleAttempt = client.connectStoredHost();
    const staleWrite = client
      .requestJson("/api/sidebar", { method: "PATCH", body: '{"pinnedWorkspaceIds":["old-host"]}' })
      .then(
        () => "sent",
        (err: Error) => err.message,
      );
    // 2) User re-pairs to Fresh Mac while old connect is still hanging
    await client.pairWithOfferUri(encodePairingUri(newOffer), "Phone");
    expect(client.isConnected()).toBe(true);

    // 3) Fresh Mac drops briefly while old connect is STILL hanging
    newPair1.daemonTransport.close(1006, "wifi_switch");
    await new Promise((r) => setTimeout(r, 10));
    expect(client.isConnected()).toBe(false);

    // 4) Immediate RPC / reconnect to Fresh Mac MUST NOT wait on hanging old host connectPromise
    const res = await client.requestJson<{ ok: boolean }>("/api/workspaces");
    expect(res).toEqual({ ok: true });
    expect(client.isConnected()).toBe(true);
    expect(newConnectCount).toBe(2);

    // 5) Old connect eventually fails without disturbing Fresh Mac
    resolveStale(new Error("old timeout"));
    await staleAttempt;
    // A write queued for the old host is dropped, not delivered to the new one
    expect(await staleWrite).toMatch(/host changed/);
    expect(client.isConnected()).toBe(true);
    expect(client.getStoredHost()?.deviceId).toBe("dev_fresh");

    // 6) An app that starts over needs a new hello, which only a new connection brings
    const seen: boolean[] = [];
    client.subscribe({ onStatusChange: (connected) => seen.push(connected) });
    await client.reconnect();
    expect(seen).toEqual([true, false, true]);
    expect(newConnectCount).toBe(3);
    client.disconnectAndForget();
  });

  it("reports connecting phase while dialing a stored host and clears cached snapshot on disconnect", async () => {
    const daemonKeys = generateKeyPair();
    const daemonPublicKey = exportPublicKey(daemonKeys.publicKey);
    const keyFingerprint = computePublicKeyFingerprint(daemonPublicKey);
    const storedHost: StoredRemoteHost = {
      hostName: "Demo Mac",
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId: `rt-${"d".repeat(52)}`,
      daemonPublicKey,
      keyFingerprint,
      deviceId: "dev_phase_test",
      deviceName: "Test Phone",
      deviceToken: "devtok_phase",
    };

    const backing = new Map<string, string>([
      [REMOTE_HOST_STORAGE_KEY, JSON.stringify(storedHost)],
      [REMOTE_SNAPSHOT_STORAGE_KEY, JSON.stringify({ v: 1, hostDeviceId: "dev_phase_test", savedAt: 1, workspaces: [], importedSessions: [], chatSessions: [] })],
    ]);
    const storage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v); },
      removeItem: (k: string) => { backing.delete(k); },
    };

    const { clientTransport, daemonTransport } = createInMemoryLinkedTransports();
    void openDaemonSecureChannel(daemonTransport, { daemonKeyPair: daemonKeys }).then((ch) => {
      ch.onMessage((raw) => {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg["type"] === "device_auth") {
          void ch.send(
            JSON.stringify({
              type: "auth_ok",
              device: {
                id: storedHost.deviceId,
                name: storedHost.deviceName,
                pairedAt: "2026-12-27T00:00:00.000Z",
                lastSeenAt: "2026-12-27T00:00:00.000Z",
              },
              daemonInfo: {
                hostName: storedHost.hostName,
                protocolVersion: 1,
                keyFingerprint,
              },
            }),
          );
          void ch.send(
            JSON.stringify({
              type: "hello",
              workspaces: [{ id: "ws-early", name: "early", cwd: "/work/early", createdAt: "2026-12-27T00:00:00.000Z", updatedAt: "2026-12-27T00:00:00.000Z" }],
            }),
          );
        }
      });
    });

    const client = new RemoteRelayClient({
      storage,
      createTransport: async () => clientTransport,
    });
    expect(client.getConnectionPhase()).toBe("connecting");

    // Connect BEFORE any daemon-message subscriber attaches (mirrors eager startup)
    await client.connectStoredHost();
    await new Promise((r) => setTimeout(r, 15));
    expect(client.getConnectionPhase()).toBe("connected");

    const phases: RemoteConnectionPhase[] = [];
    const received: Record<string, unknown>[] = [];
    client.subscribe({
      onPhaseChange: (phase) => phases.push(phase),
      onDaemonMessage: (msg) => received.push(msg),
    });
    expect(phases).toEqual(["connected"]);
    expect(received.some((m) => m["type"] === "hello")).toBe(true);

    client.disconnectAndForget();
    expect(client.getConnectionPhase()).toBe("offline");
    expect(backing.has(REMOTE_SNAPSHOT_STORAGE_KEY)).toBe(false);
  });
});
