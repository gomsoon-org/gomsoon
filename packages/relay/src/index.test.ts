import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { computePublicKeyFingerprint, exportPublicKey, generateKeyPair } from "./e2ee.js";
import { startRelay, type RunningRelay } from "./index.js";
import {
  deriveRelayRouteId,
  formatRelayPreimageAuthHeader,
  generateRelayRouteSecret,
} from "./route-auth.js";

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
}

function waitForJson(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    ws.once("message", (data) => {
      resolve(JSON.parse(Buffer.from(data as Buffer).toString("utf8")) as Record<string, unknown>);
    });
  });
}

function waitForPings(ws: WebSocket, target: number, timeoutMs = 3_000): Promise<void> {
  return new Promise((resolve, reject) => {
    let count = 0;
    const timer = setTimeout(() => {
      ws.off("ping", onPing);
      reject(new Error(`Timed out waiting for ${target} pings (saw ${count})`));
    }, timeoutMs);
    const onPing = () => {
      count += 1;
      if (count >= target) {
        clearTimeout(timer);
        ws.off("ping", onPing);
        resolve();
      }
    };
    ws.on("ping", onPing);
  });
}

describe("@gomsoon/relay", () => {
  let relay: RunningRelay | undefined;

  afterEach(async () => {
    if (relay) {
      await relay.close();
      relay = undefined;
    }
  });

  it("rejects non-rt legacy routes, offline client route allocation, and enforces per-route and global caps", async () => {
    relay = await startRelay({
      host: "127.0.0.1",
      port: 0,
      maxClientsPerRoute: 1,
      maxTotalConnections: 2,
      maxRoutes: 1,
    });

    // Legacy non-rt route must be rejected
    const legacyWs = new WebSocket(`ws://${relay.host}:${relay.port}/relay?route=route_test_123456&role=client`);
    expect(await new Promise<number>((r) => legacyWs.once("close", (c) => r(c)))).toBe(1008);

    const secretA = generateRelayRouteSecret();
    const routeA = deriveRelayRouteId(secretA);
    const baseA = `ws://${relay.host}:${relay.port}/relay?route=${routeA}`;

    // Unauthenticated client cannot allocate a route bucket when daemon is offline
    const offlineClient = new WebSocket(`${baseA}&role=client`);
    expect(await new Promise<number>((r) => offlineClient.once("close", (c) => r(c)))).toBe(1001);
    const healthAfterOffline = (await (
      await fetch(`http://${relay.host}:${relay.port}/healthz`)
    ).json()) as { activeRoutes: number };
    expect(healthAfterOffline.activeRoutes).toBe(0);

    // Authenticated daemon opens route A (connection 1 of 2, route 1 of 1)
    const daemonA = new WebSocket(`${baseA}&role=daemon&channel=control`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secretA) },
    });
    const initSync = waitForJson(daemonA);
    await waitForOpen(daemonA);
    await initSync;

    // Second route daemon exceeds maxRoutes (1)
    const secretB = generateRelayRouteSecret();
    const routeB = deriveRelayRouteId(secretB);
    const daemonB = new WebSocket(`ws://${relay.host}:${relay.port}/relay?route=${routeB}&role=daemon&channel=control`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secretB) },
    });
    expect(await new Promise<number>((r) => daemonB.once("close", (c) => r(c)))).toBe(1013);

    // First client on routeA succeeds (connection 2 of 2, client 1 of 1)
    const client1 = new WebSocket(`${baseA}&role=client`);
    await waitForOpen(client1);

    // Third connection exceeds maxTotalConnections (2)
    const extraConn = new WebSocket(`${baseA}&role=client`);
    expect(await new Promise<number>((r) => extraConn.once("close", (c) => r(c)))).toBe(1013);

    client1.close();
    daemonA.close();
  });

  it("enforces rt-* preimage auth for daemon sockets and isolates 1:1 multiplexed client channels", async () => {
    relay = await startRelay({ host: "127.0.0.1", port: 0, maxClientsPerRoute: 2 });
    const secret = generateRelayRouteSecret();
    const otherSecret = generateRelayRouteSecret();
    const routeId = deriveRelayRouteId(secret);
    const base = `ws://${relay.host}:${relay.port}/relay?route=${routeId}`;

    // Reject missing or wrong preimage auth on rt-* daemon socket
    const unauthDaemon = new WebSocket(`${base}&role=daemon&channel=control`);
    expect(await new Promise<number>((resolve) => unauthDaemon.once("close", (c) => resolve(c)))).toBe(1008);

    const wrongDaemon = new WebSocket(`${base}&role=daemon&channel=control`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(otherSecret) },
    });
    expect(await new Promise<number>((resolve) => wrongDaemon.once("close", (c) => resolve(c)))).toBe(1008);

    // Authorized daemon control socket connects and receives initial sync
    const controlWs = new WebSocket(`${base}&role=daemon&channel=control`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    const initialSyncPromise = waitForJson(controlWs);
    await waitForOpen(controlWs);
    expect(await initialSyncPromise).toEqual({ type: "sync", connectionIds: [] });

    // Two clients connect; daemon receives distinct connectionIds; 3rd exceeds maxClientsPerRoute
    const connected1Promise = waitForJson(controlWs);
    const client1 = new WebSocket(`${base}&role=client`);
    await waitForOpen(client1);
    const cid1 = String((await connected1Promise).connectionId);

    const connected2Promise = waitForJson(controlWs);
    const client2 = new WebSocket(`${base}&role=client`);
    await waitForOpen(client2);
    const cid2 = String((await connected2Promise).connectionId);
    expect(cid1).not.toBe(cid2);

    const client3 = new WebSocket(`${base}&role=client`);
    expect(await new Promise<number>((resolve) => client3.once("close", (c) => resolve(c)))).toBe(1013);

    // Daemon opens dedicated 1:1 data sockets for each client
    const data1 = new WebSocket(`${base}&role=daemon&connectionId=${cid1}`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    const data2 = new WebSocket(`${base}&role=daemon&connectionId=${cid2}`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    await Promise.all([waitForOpen(data1), waitForOpen(data2)]);

    const gotAtClient1 = new Promise<string>((resolve) => {
      client1.once("message", (d) => resolve(Buffer.from(d as Buffer).toString()));
    });
    let client2Leaked = false;
    client2.once("message", () => {
      client2Leaked = true;
    });

    data1.send(Buffer.from("only-for-client-1"));
    expect(await gotAtClient1).toBe("only-for-client-1");
    await new Promise((r) => setTimeout(r, 30));
    expect(client2Leaked).toBe(false);

    // Disconnecting client1 notifies daemon control socket
    const disconnectedPromise = waitForJson(controlWs);
    client1.close();
    expect(await disconnectedPromise).toEqual({ type: "disconnected", connectionId: cid1 });

    data1.close();
    data2.close();
    client2.close();
    controlWs.close();
  });

  it("survives oversized client payloads and terminates silent sockets even if they send control frames (P2-C3)", async () => {
    relay = await startRelay({
      host: "127.0.0.1",
      port: 0,
      maxPayloadBytes: 256,
      heartbeatIntervalMs: 80,
    });
    const secret = generateRelayRouteSecret();
    const routeId = deriveRelayRouteId(secret);
    const base = `ws://${relay.host}:${relay.port}/relay?route=${routeId}`;

    // Invalid connectionId must not leak an active route bucket
    const badData = new WebSocket(`${base}&role=daemon&connectionId=bad!`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    expect(await new Promise<number>((r) => badData.once("close", (c) => r(c)))).toBe(1008);
    const healthAfterBad = (await (
      await fetch(`http://${relay.host}:${relay.port}/healthz`)
    ).json()) as { activeRoutes: number };
    expect(healthAfterBad.activeRoutes).toBe(0);

    // Open daemon control socket so clients can connect
    const controlWs = new WebSocket(`${base}&role=daemon&channel=control`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    await waitForOpen(controlWs);

    // Oversized frame must close offending socket without crashing the relay
    const attacker = new WebSocket(`${base}&role=client`);
    await waitForOpen(attacker);
    const attackerClosed = new Promise<number>((r) => attacker.once("close", (c) => r(c)));
    attacker.send(Buffer.alloc(1024, 0x41));
    expect(await attackerClosed).toBe(1009);

    // Control socket with autoPong: false that keeps sending {"type":"ping"} STILL gets terminated by protocol heartbeat
    const silentSecret = generateRelayRouteSecret();
    const silentRoute = deriveRelayRouteId(silentSecret);
    const silentControl = new WebSocket(
      `ws://${relay.host}:${relay.port}/relay?route=${silentRoute}&role=daemon&channel=control`,
      {
        headers: { Authorization: formatRelayPreimageAuthHeader(silentSecret) },
        autoPong: false,
      },
    );
    await waitForOpen(silentControl);
    const floodInterval = setInterval(() => {
      if (silentControl.readyState === WebSocket.OPEN) {
        silentControl.send(JSON.stringify({ type: "ping" }));
      }
    }, 20);
    const silentClosed = await new Promise<number>((resolve) => {
      silentControl.once("close", (code) => resolve(code));
    });
    clearInterval(floodInterval);
    expect(silentClosed).toBe(1006);

    controlWs.close();
    const healthRes = await fetch(`http://${relay.host}:${relay.port}/healthz`);
    expect(healthRes.status).toBe(200);
  });

  it("keeps a client whose pong is late", async () => {
    relay = await startRelay({ host: "127.0.0.1", port: 0, heartbeatIntervalMs: 60 });
    const secret = generateRelayRouteSecret();
    const ws = new WebSocket(
      `ws://${relay.host}:${relay.port}/relay?route=${deriveRelayRouteId(secret)}&role=daemon&channel=control`,
      { headers: { Authorization: formatRelayPreimageAuthHeader(secret) }, autoPong: false },
    );
    let pings = 0;
    ws.on("ping", () => {
      pings += 1;
      if (pings % 2 === 0) ws.pong();
    });
    await waitForOpen(ws);
    await vi.waitFor(() => expect(pings).toBeGreaterThanOrEqual(8), 5000);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it("terminates stalled socket pair immediately when backpressure limit is exceeded", async () => {
    relay = await startRelay({
      host: "127.0.0.1",
      port: 0,
      maxBufferedBytes: 256,
      heartbeatIntervalMs: 0,
    });
    const secret = generateRelayRouteSecret();
    const routeId = deriveRelayRouteId(secret);
    const base = `ws://${relay.host}:${relay.port}/relay?route=${routeId}`;

    const controlWs = new WebSocket(`${base}&role=daemon&channel=control`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    const initSync = waitForJson(controlWs);
    await waitForOpen(controlWs);
    await initSync;

    const connEvt = waitForJson(controlWs);
    const clientWs = new WebSocket(`${base}&role=client`);
    await waitForOpen(clientWs);
    const { connectionId } = await connEvt;

    const dataWs = new WebSocket(`${base}&role=daemon&connectionId=${String(connectionId)}`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    await waitForOpen(dataWs);

    // Single payload larger than maxBufferedBytes (1) immediately terminates target and closes source with 1013
    const dataClosed = new Promise<number>((resolve) => dataWs.once("close", (code) => resolve(code)));
    dataWs.send(Buffer.alloc(1024, 0x55));
    const closeCode = await dataClosed;
    expect(closeCode).toBe(1013);

    clientWs.terminate();
    controlWs.close();
  });

  it("computes deterministic sha256 public key fingerprints", () => {
    const kp = generateKeyPair();
    const pubB64 = exportPublicKey(kp.publicKey);
    const fp = computePublicKeyFingerprint(pubB64);
    expect(fp).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(computePublicKeyFingerprint(pubB64)).toBe(fp);
  });

  it("evicts the client with the most unanswered pings when a route is full and notifies the daemon first", async () => {
    relay = await startRelay({
      host: "127.0.0.1",
      port: 0,
      maxClientsPerRoute: 2,
      heartbeatIntervalMs: 120,
    });
    const secret = generateRelayRouteSecret();
    const routeId = deriveRelayRouteId(secret);
    const base = `ws://${relay.host}:${relay.port}/relay?route=${routeId}`;

    const controlEvents: Record<string, unknown>[] = [];
    const controlWs = new WebSocket(`${base}&role=daemon&channel=control`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    controlWs.on("message", (data) => {
      controlEvents.push(JSON.parse(Buffer.from(data as Buffer).toString("utf8")) as Record<string, unknown>);
    });
    await waitForOpen(controlWs);
    await vi.waitFor(() => expect(controlEvents.length).toBeGreaterThanOrEqual(1), 2000);

    // Connect silent1 and wait for its first unanswered ping
    const silent1 = new WebSocket(`${base}&role=client`, { autoPong: false });
    const silent1FirstPing = waitForPings(silent1, 1);
    const silent1SecondPing = waitForPings(silent1, 2);
    await waitForOpen(silent1);
    await vi.waitFor(() => expect(controlEvents.length).toBeGreaterThanOrEqual(2), 2000);
    const cid1 = String(controlEvents[1]!.connectionId);

    const data1 = new WebSocket(`${base}&role=daemon&connectionId=${cid1}`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    await waitForOpen(data1);
    await silent1FirstPing;

    // Connect silent2 and wait for one more heartbeat so silent1 has 2 unanswered pings and silent2 has 1
    const silent2 = new WebSocket(`${base}&role=client`, { autoPong: false });
    const silent2FirstPing = waitForPings(silent2, 1);
    await waitForOpen(silent2);
    await vi.waitFor(() => expect(controlEvents.length).toBeGreaterThanOrEqual(3), 2000);
    const cid2 = String(controlEvents[2]!.connectionId);

    const data2 = new WebSocket(`${base}&role=daemon&connectionId=${cid2}`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    await waitForOpen(data2);
    await Promise.all([silent1SecondPing, silent2FirstPing]);

    const silent1Closed = new Promise<number>((resolve) => silent1.once("close", (code) => resolve(code)));
    const data1Closed = new Promise<number>((resolve) => data1.once("close", (code) => resolve(code)));
    const eventsBeforeEviction = controlEvents.length;

    // Third client should evict silent1 (2 unanswered pings > silent2's 1)
    const client3 = new WebSocket(`${base}&role=client`);
    await waitForOpen(client3);

    expect(await silent1Closed).toBe(1001);
    expect(await data1Closed).toBe(1001);
    expect(silent2.readyState).toBe(WebSocket.OPEN);
    expect(client3.readyState).toBe(WebSocket.OPEN);

    await vi.waitFor(() => expect(controlEvents.length).toBeGreaterThanOrEqual(eventsBeforeEviction + 2), 2000);
    const afterEviction = controlEvents.slice(eventsBeforeEviction);
    expect(afterEviction[0]).toEqual({ type: "disconnected", connectionId: cid1 });
    expect(afterEviction[1]?.type).toBe("connected");
    const cid3 = String(afterEviction[1]!.connectionId);
    expect(cid3).not.toBe(cid1);
    expect(cid3).not.toBe(cid2);

    // Wait briefly to verify no duplicate disconnected event is sent for cid1
    await new Promise((r) => setTimeout(r, 40));
    const disconnectedForCid1 = controlEvents.filter(
      (e) => e.type === "disconnected" && e.connectionId === cid1,
    );
    expect(disconnectedForCid1).toHaveLength(1);

    client3.close();
    silent2.close();
    data2.close();
    controlWs.close();
  });

  it("evicts the oldest client on a tie at 1 unanswered ping", async () => {
    relay = await startRelay({
      host: "127.0.0.1",
      port: 0,
      maxClientsPerRoute: 2,
      heartbeatIntervalMs: 120,
    });
    const secret = generateRelayRouteSecret();
    const routeId = deriveRelayRouteId(secret);
    const base = `ws://${relay.host}:${relay.port}/relay?route=${routeId}`;

    const controlEvents: Record<string, unknown>[] = [];
    const controlWs = new WebSocket(`${base}&role=daemon&channel=control`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    controlWs.on("message", (data) => {
      controlEvents.push(JSON.parse(Buffer.from(data as Buffer).toString("utf8")) as Record<string, unknown>);
    });
    await waitForOpen(controlWs);
    await vi.waitFor(() => expect(controlEvents.length).toBeGreaterThanOrEqual(1), 2000);

    const silent1 = new WebSocket(`${base}&role=client`, { autoPong: false });
    const silent1Ping = waitForPings(silent1, 1);
    const silent2 = new WebSocket(`${base}&role=client`, { autoPong: false });
    const silent2Ping = waitForPings(silent2, 1);
    await Promise.all([waitForOpen(silent1), waitForOpen(silent2)]);
    await vi.waitFor(() => expect(controlEvents.length).toBeGreaterThanOrEqual(3), 2000);
    const cid1 = String(controlEvents[1]!.connectionId);

    // Wait for 1 unanswered ping on both
    await Promise.all([silent1Ping, silent2Ping]);

    const silent1Closed = new Promise<number>((resolve) => silent1.once("close", (code) => resolve(code)));
    const eventsBefore = controlEvents.length;

    const client3 = new WebSocket(`${base}&role=client`);
    await waitForOpen(client3);

    expect(await silent1Closed).toBe(1001);
    expect(silent2.readyState).toBe(WebSocket.OPEN);
    expect(client3.readyState).toBe(WebSocket.OPEN);
    await vi.waitFor(() => expect(controlEvents.length).toBeGreaterThanOrEqual(eventsBefore + 2), 2000);
    expect(controlEvents[eventsBefore]).toEqual({ type: "disconnected", connectionId: cid1 });
    expect(controlEvents[eventsBefore + 1]?.type).toBe("connected");

    client3.close();
    silent2.close();
    controlWs.close();
  });

  it("does not evict a silent client when the incoming client is over its transfer limit", async () => {
    relay = await startRelay({
      host: "127.0.0.1",
      port: 0,
      maxClientsPerRoute: 1,
      heartbeatIntervalMs: 200,
      trustProxy: true,
      limits: { dailyBytesPerAddress: 600 },
    });

    // Route A: daemon + silent1 from address 198.51.100.1
    const secretA = generateRelayRouteSecret();
    const routeA = deriveRelayRouteId(secretA);
    const baseA = `ws://${relay.host}:${relay.port}/relay?route=${routeA}`;
    const controlA = new WebSocket(`${baseA}&role=daemon&channel=control`, {
      headers: {
        Authorization: formatRelayPreimageAuthHeader(secretA),
        "X-Forwarded-For": "198.51.100.1",
      },
    });
    const syncA = waitForJson(controlA);
    await waitForOpen(controlA);
    await syncA;

    const silent1 = new WebSocket(`${baseA}&role=client`, {
      autoPong: false,
      headers: { "X-Forwarded-For": "198.51.100.1" },
    });
    const silent1Ping = waitForPings(silent1, 1);
    await waitForOpen(silent1);
    await silent1Ping;

    // Route B: exhaust daily transfer limit of address 198.51.100.2
    const secretB = generateRelayRouteSecret();
    const routeB = deriveRelayRouteId(secretB);
    const baseB = `ws://${relay.host}:${relay.port}/relay?route=${routeB}`;
    const controlB = new WebSocket(`${baseB}&role=daemon&channel=control`, {
      headers: {
        Authorization: formatRelayPreimageAuthHeader(secretB),
        "X-Forwarded-For": "198.51.100.3",
      },
    });
    const syncB = waitForJson(controlB);
    await waitForOpen(controlB);
    await syncB;

    const connB = waitForJson(controlB);
    const spender = new WebSocket(`${baseB}&role=client`, {
      headers: { "X-Forwarded-For": "198.51.100.2" },
    });
    await waitForOpen(spender);
    const cidB = String((await connB).connectionId);
    const dataB = new WebSocket(`${baseB}&role=daemon&connectionId=${cidB}`, {
      headers: {
        Authorization: formatRelayPreimageAuthHeader(secretB),
        "X-Forwarded-For": "198.51.100.3",
      },
    });
    await waitForOpen(dataB);
    const spenderClosed = new Promise<number>((resolve) => spender.once("close", (code) => resolve(code)));
    // Send two 300-byte frames: first spends ~415 bytes, second exceeds 600-byte daily limit
    spender.send(Buffer.alloc(300, 0x41));
    spender.send(Buffer.alloc(300, 0x42));
    expect(await spenderClosed).toBe(1013);

    // Now address 198.51.100.2 tries to connect to Route A (which is full with silent1 at 1 unanswered ping)
    const overLimitClient = new WebSocket(`${baseA}&role=client`, {
      headers: { "X-Forwarded-For": "198.51.100.2" },
    });
    const overLimitClose = await new Promise<{ code: number; reason: string }>((resolve) =>
      overLimitClient.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") })),
    );
    expect(overLimitClose).toEqual({ code: 1013, reason: "address_transfer_limit" });
    expect(silent1.readyState).toBe(WebSocket.OPEN);

    silent1.close();
    controlA.close();
    dataB.close();
    controlB.close();
  });

  it("refuses a new client with route_client_limit_reached when all clients answer heartbeats", async () => {
    relay = await startRelay({
      host: "127.0.0.1",
      port: 0,
      maxClientsPerRoute: 1,
      heartbeatIntervalMs: 150,
    });
    const secret = generateRelayRouteSecret();
    const routeId = deriveRelayRouteId(secret);
    const base = `ws://${relay.host}:${relay.port}/relay?route=${routeId}`;

    const controlWs = new WebSocket(`${base}&role=daemon&channel=control`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    const initSync = waitForJson(controlWs);
    await waitForOpen(controlWs);
    await initSync;

    const liveClient = new WebSocket(`${base}&role=client`);
    const twoPings = waitForPings(liveClient, 2);
    await waitForOpen(liveClient);
    await twoPings;
    // Give the 2nd autoPong a short beat to reach the relay while staying well before the 3rd ping.
    await new Promise((r) => setTimeout(r, 20));

    const extraClient = new WebSocket(`${base}&role=client`);
    const extraClose = await Promise.race([
      new Promise<{ code: number; reason: string }>((resolve) =>
        extraClient.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") })),
      ),
      new Promise<{ code: number; reason: string }>((resolve) =>
        liveClient.once("close", (code, reason) => resolve({ code, reason: `evicted:${reason.toString("utf8")}` })),
      ),
    ]);
    expect(extraClose).toEqual({ code: 1013, reason: "route_client_limit_reached" });
    expect(liveClient.readyState).toBe(WebSocket.OPEN);

    extraClient.close();
    liveClient.close();
    controlWs.close();
  });

  it("does not evict a throttled paused client whose pong cannot be read yet", async () => {
    relay = await startRelay({
      host: "127.0.0.1",
      port: 0,
      maxClientsPerRoute: 1,
      heartbeatIntervalMs: 120,
      limits: {
        socket: {
          bytesPerSecond: 1000,
          burstBytes: 500,
          messagesPerSecond: 1000,
          burstMessages: 1000,
        },
      },
    });
    const secret = generateRelayRouteSecret();
    const routeId = deriveRelayRouteId(secret);
    const base = `ws://${relay.host}:${relay.port}/relay?route=${routeId}`;

    const controlWs = new WebSocket(`${base}&role=daemon&channel=control`, {
      headers: { Authorization: formatRelayPreimageAuthHeader(secret) },
    });
    const initSync = waitForJson(controlWs);
    await waitForOpen(controlWs);
    await initSync;

    const throttled = new WebSocket(`${base}&role=client`, { autoPong: false });
    const firstPing = waitForPings(throttled, 1);
    await waitForOpen(throttled);
    // Let 1 unanswered ping accumulate, then exceed socket burstBytes so relay pauses this socket
    await firstPing;
    throttled.send(Buffer.alloc(400, 0x41));
    throttled.send(Buffer.alloc(400, 0x42));
    throttled.send(Buffer.alloc(400, 0x43));
    await new Promise((r) => setTimeout(r, 30));

    const extraClient = new WebSocket(`${base}&role=client`);
    const outcome = await Promise.race([
      new Promise<{ code: number; reason: string }>((resolve) =>
        extraClient.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") })),
      ),
      new Promise<{ code: number; reason: string }>((resolve) =>
        throttled.once("close", (code, reason) => resolve({ code, reason: `evicted:${reason.toString("utf8")}` })),
      ),
    ]);
    expect(outcome).toEqual({ code: 1013, reason: "route_client_limit_reached" });
    expect(throttled.readyState).toBe(WebSocket.OPEN);

    extraClient.close();
    throttled.close();
    controlWs.close();
  });
});
