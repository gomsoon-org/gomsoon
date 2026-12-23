import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect as connectTcp, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  addressDayLimit,
  quotaKey,
  startRelay,
  TokenBucket,
  TransferBudget,
  type RelayOptions,
  type RunningRelay,
} from "./index.js";
import {
  deriveRelayRouteId,
  formatRelayPreimageAuthHeader,
  generateRelayRouteSecret,
} from "./route-auth.js";

interface Closed {
  code: number;
  reason: string;
}

interface Peer {
  ws: WebSocket;
  closed: Promise<Closed>;
  texts: string[];
}

function connect(url: string, headers: Record<string, string> = {}): Peer {
  const ws = new WebSocket(url, { headers });
  const texts: string[] = [];
  ws.on("message", (data) => texts.push(Buffer.from(data as Buffer).toString("utf8")));
  ws.on("error", () => {});
  const closed = new Promise<Closed>((resolve) => {
    ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
  });
  return { ws, closed, texts };
}

async function waitUntil(check: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Condition timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function newRoute(relay: RunningRelay) {
  const secret = generateRelayRouteSecret();
  const routeId = deriveRelayRouteId(secret);
  return {
    secret,
    routeId,
    base: `ws://${relay.host}:${relay.port}/relay?route=${routeId}`,
    auth: { Authorization: formatRelayPreimageAuthHeader(secret) },
  };
}

/** Daemon control channel that has received its first sync, so it is admitted. */
async function openDaemon(relay: RunningRelay, headers: Record<string, string> = {}) {
  const route = newRoute(relay);
  const control = connect(`${route.base}&role=daemon&channel=control`, {
    ...route.auth,
    ...headers,
  });
  await waitUntil(() => control.texts.length > 0);
  return { ...route, control };
}

async function openPair(
  relay: RunningRelay,
  daemon: Awaited<ReturnType<typeof openDaemon>>,
  headers: Record<string, string> = {},
) {
  const seen = daemon.control.texts.length;
  const client = connect(`${daemon.base}&role=client`, headers);
  await waitUntil(() => daemon.control.texts.length > seen);
  const { connectionId } = JSON.parse(daemon.control.texts[seen]!) as { connectionId: string };
  const data = connect(`${daemon.base}&role=daemon&connectionId=${connectionId}`, {
    ...daemon.auth,
    ...headers,
  });
  await waitUntil(() => data.ws.readyState === WebSocket.OPEN);
  // The relay attaches the data socket just after the upgrade completes.
  await new Promise((r) => setTimeout(r, 30));
  return { client, data };
}

const from = (address: string) => ({ "X-Forwarded-For": address });

const MIB = 1024 * 1024;
const roomy = { bytesPerSecond: 10_000_000, burstBytes: 10_000_000 };

describe("relay limits", () => {
  let relay: RunningRelay | undefined;
  let tempDir: string | undefined;

  const start = async (options: RelayOptions = {}) => {
    relay = await startRelay({ host: "127.0.0.1", port: 0, log: () => {}, ...options });
    return relay;
  };

  afterEach(async () => {
    await relay?.close();
    relay = undefined;
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("limits how many routes one address can hold, counting the address the proxy saw", async () => {
    const running = await start({ trustProxy: true, limits: { routesPerAddress: 1 } });
    await openDaemon(running, from("203.0.113.5"));

    const second = newRoute(running);
    const rejected = connect(`${second.base}&role=daemon&channel=control`, {
      ...second.auth,
      ...from("198.51.100.1, 203.0.113.5"),
    });
    expect(await rejected.closed).toEqual({ code: 1013, reason: "address_route_limit" });

    await openDaemon(running, from("198.51.100.9"));
  });

  it("ignores X-Forwarded-For when it is not behind a proxy", async () => {
    const running = await start({ limits: { routesPerAddress: 1 } });
    await openDaemon(running, from("203.0.113.5"));

    const second = newRoute(running);
    const rejected = connect(`${second.base}&role=daemon&channel=control`, {
      ...second.auth,
      ...from("198.51.100.9"),
    });
    expect(await rejected.closed).toEqual({ code: 1013, reason: "address_route_limit" });
  });

  it("limits how many connections one address can hold", async () => {
    const running = await start({ trustProxy: true, limits: { connectionsPerAddress: 2 } });
    const daemon = await openDaemon(running, from("203.0.113.5"));
    await openPair(running, daemon, from("198.51.100.9"));
    const second = connect(`${daemon.base}&role=client`, from("198.51.100.9"));
    expect(await second.closed).toEqual({ code: 1013, reason: "address_connection_limit" });
  });

  it("limits how often one address can connect", async () => {
    const running = await start({
      trustProxy: true,
      limits: { connectAttemptBurst: 2, connectAttemptsPerSecond: 0.01 },
    });
    await openDaemon(running, from("203.0.113.5"));
    await openDaemon(running, from("203.0.113.5"));
    const third = newRoute(running);
    const rejected = connect(`${third.base}&role=daemon&channel=control`, {
      ...third.auth,
      ...from("203.0.113.5"),
    });
    expect(await rejected.closed).toEqual({ code: 1013, reason: "rate_limited" });
    await openDaemon(running, from("198.51.100.9"));
  });

  it("slows a client over its bandwidth without dropping frames or delaying another client", async () => {
    const running = await start({
      limits: {
        socket: {
          bytesPerSecond: 200_000,
          burstBytes: 100_000,
          messagesPerSecond: 1000,
          burstMessages: 1000,
        },
      },
    });
    const daemon = await openDaemon(running);
    const heavy = await openPair(running, daemon);
    const light = await openPair(running, daemon);

    const startedAt = Date.now();
    for (let index = 0; index < 10; index += 1) {
      heavy.client.ws.send(String(index).repeat(50_000));
    }
    await waitUntil(() => heavy.data.texts.length >= 2);

    const lightSentAt = Date.now();
    light.client.ws.send("hello");
    await waitUntil(() => light.data.texts.length === 1);
    expect(Date.now() - lightSentAt).toBeLessThan(400);
    expect(heavy.data.texts.length).toBeLessThan(10);

    await waitUntil(() => heavy.data.texts.length === 10);
    // 500 kB at 200 kB/s with a 100 kB burst needs about 2 s.
    expect(Date.now() - startedAt).toBeGreaterThan(1500);
    expect(heavy.data.texts.map((text) => text[0]).join("")).toBe("0123456789");
    expect(heavy.client.ws.readyState).toBe(WebSocket.OPEN);
  }, 15_000);

  it("slows a sender over its message rate", async () => {
    const running = await start({
      limits: {
        socket: {
          bytesPerSecond: 10_000_000,
          burstBytes: 10_000_000,
          messagesPerSecond: 50,
          burstMessages: 10,
        },
      },
    });
    const daemon = await openDaemon(running);
    const pair = await openPair(running, daemon);
    const startedAt = Date.now();
    for (let index = 0; index < 60; index += 1) {
      pair.client.ws.send("x");
      await new Promise((r) => setTimeout(r, 1));
    }
    await waitUntil(() => pair.data.texts.length === 60);
    expect(Date.now() - startedAt).toBeGreaterThan(700);
  });

  it("does not drop a slowed client because its pong waits behind its own data", async () => {
    const running = await start({
      heartbeatIntervalMs: 60,
      limits: {
        socket: {
          bytesPerSecond: 200_000,
          burstBytes: 50_000,
          messagesPerSecond: 1000,
          burstMessages: 1000,
        },
      },
    });
    const daemon = await openDaemon(running);
    const pair = await openPair(running, daemon);
    for (let index = 0; index < 6; index += 1) {
      pair.client.ws.send("y".repeat(80_000));
    }
    await waitUntil(() => pair.data.texts.length === 6);
    expect(pair.client.ws.readyState).toBe(WebSocket.OPEN);
  }, 15_000);

  it("stops forwarding when the monthly transfer budget is spent, also after a restart", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-usage-"));
    const options: RelayOptions = {
      monthlyTransferBytes: 2000,
      usageFile: join(tempDir, "usage.json"),
    };
    let running = await start(options);
    let daemon = await openDaemon(running);
    const pair = await openPair(running, daemon);
    pair.client.ws.send("a".repeat(1000));
    await waitUntil(() => pair.data.texts.length === 1);
    pair.client.ws.send("b".repeat(1000));
    expect(await pair.client.closed).toEqual({ code: 1013, reason: "relay_transfer_limit" });
    expect(pair.data.texts).toHaveLength(1);

    const late = connect(`${daemon.base}&role=client`);
    expect(await late.closed).toEqual({ code: 1013, reason: "relay_transfer_limit" });

    await running.close();
    running = await start(options);
    const route = newRoute(running);
    const control = connect(`${route.base}&role=daemon&channel=control`, route.auth);
    expect(await control.closed).toEqual({ code: 1013, reason: "relay_transfer_limit" });
  });

  it("reports which version is running on the health check", async () => {
    const running = await start({ version: "abc1234" });
    const res = await fetch(`http://${running.host}:${running.port}/healthz`);
    expect(await res.json()).toMatchObject({ ok: true, version: "abc1234" });
  });

  it("tells peers it is restarting when it shuts down", async () => {
    const running = await start();
    const daemon = await openDaemon(running);
    const pair = await openPair(running, daemon);
    const closing = running.close();
    expect((await pair.client.closed).code).toBe(1012);
    expect((await daemon.control.closed).code).toBe(1012);
    await closing;
    relay = undefined;
  });

  it("logs counts without addresses, route IDs, secrets, or content", async () => {
    const lines: string[] = [];
    const running = await start({
      trustProxy: true,
      limits: { routesPerAddress: 1 },
      log: (entry) => lines.push(JSON.stringify(entry)),
    });
    const daemon = await openDaemon(running, from("203.0.113.5"));
    const pair = await openPair(running, daemon, from("203.0.113.5"));
    pair.client.ws.send("private message");
    await waitUntil(() => pair.data.texts.length === 1);
    const second = newRoute(running);
    await connect(`${second.base}&role=daemon&channel=control`, {
      ...second.auth,
      ...from("203.0.113.5"),
    }).closed;
    await running.close();
    relay = undefined;

    const output = lines.join("\n");
    expect(output).toContain("address_route_limit");
    for (const secret of ["203.0.113", daemon.routeId, daemon.secret, "private message"]) {
      expect(output).not.toContain(secret);
    }
  });

  it("lets many Macs behind one address each hold a route", async () => {
    const running = await start({ trustProxy: true });
    for (let index = 0; index < 8; index += 1) await openDaemon(running, from("203.0.113.5"));
  });

  it("does not let a flood of tiny messages hold up another client on the route", async () => {
    const running = await start({
      limits: {
        socket: { ...roomy, messagesPerSecond: 50, burstMessages: 10 },
        route: { ...roomy, messagesPerSecond: 150, burstMessages: 20 },
      },
    });
    const daemon = await openDaemon(running);
    const heavy = await openPair(running, daemon);
    const light = await openPair(running, daemon);
    for (let index = 0; index < 3000; index += 1) heavy.client.ws.send("x");
    await sleep(200);

    const sentAt = Date.now();
    light.client.ws.send("hello");
    await waitUntil(() => light.data.texts.length === 1);
    light.client.ws.send("again");
    await waitUntil(() => light.data.texts.length === 2);
    expect(Date.now() - sentAt).toBeLessThan(400);
    expect(heavy.data.texts.length).toBeLessThan(100);
    expect(heavy.client.ws.readyState).toBe(WebSocket.OPEN);
  }, 15_000);

  it("counts pings as messages", async () => {
    const running = await start({
      limits: { socket: { ...roomy, messagesPerSecond: 40, burstMessages: 10 } },
    });
    const daemon = await openDaemon(running);
    const pair = await openPair(running, daemon);
    let pongs = 0;
    pair.client.ws.on("pong", () => (pongs += 1));
    for (let index = 0; index < 50; index += 1) pair.client.ws.ping();
    await sleep(300);
    expect(pongs).toBeLessThan(35);
    await waitUntil(() => pongs === 50);
  });

  it("stops one address at its daily transfer without stopping the others", async () => {
    const running = await start({ trustProxy: true, limits: { dailyBytesPerAddress: 2000 } });
    const daemon = await openDaemon(running, from("203.0.113.5"));
    const heavy = await openPair(running, daemon, from("198.51.100.9"));
    heavy.client.ws.send("a".repeat(1000));
    await waitUntil(() => heavy.data.texts.length === 1);
    heavy.client.ws.send("b".repeat(1000));
    expect(await heavy.client.closed).toEqual({ code: 1013, reason: "address_transfer_limit" });

    const again = connect(`${daemon.base}&role=client`, from("198.51.100.9"));
    expect(await again.closed).toEqual({ code: 1013, reason: "address_transfer_limit" });

    const other = await openPair(running, daemon, from("192.0.2.7"));
    other.client.ws.send("hello");
    await waitUntil(() => other.data.texts.length === 1);
  });

  it("counts the overhead of every frame against the month", async () => {
    const running = await start({ monthlyTransferBytes: 10_000 });
    const daemon = await openDaemon(running);
    const pair = await openPair(running, daemon);
    for (let index = 0; index < 200; index += 1) pair.client.ws.send("x");
    expect(await pair.client.closed).toEqual({ code: 1013, reason: "relay_transfer_limit" });
    expect(pair.data.texts.length).toBeLessThan(110);
  });

  it("cuts off the most backed-up peer when all send buffers together grow too large", async () => {
    const running = await start({ maxBufferedBytes: 64 * MIB, maxTotalBufferedBytes: MIB });
    const daemon = await openDaemon(running);
    const stalled = await openPair(running, daemon);
    const other = await openPair(running, daemon);
    stalled.client.ws.pause();
    for (let index = 0; index < 48; index += 1) stalled.data.ws.send("z".repeat(MIB / 2));
    expect((await stalled.data.closed).code).toBe(1001);
    other.client.ws.send("hello");
    await waitUntil(() => other.data.texts.length === 1);
    stalled.client.ws.terminate();
  }, 15_000);

  it("cuts off a message that arrives in too many fragments", async () => {
    const running = await start();
    const daemon = await openDaemon(running);
    const pair = await openPair(running, daemon);
    for (let index = 0; index < 2000; index += 1) pair.client.ws.send("x", { fin: false });
    expect((await pair.client.closed).code).toBe(1008);
  });

  it("cuts off a message that trickles in as too many tiny pieces", async () => {
    const running = await start();
    const daemon = await openDaemon(running);
    const pair = await openPair(running, daemon);
    const socket = (pair.client.ws as unknown as { _socket: Socket })._socket;
    socket.setNoDelay(true);
    // The header of a masked binary frame of 1 MiB, followed by its payload one byte at a time.
    socket.write(Buffer.from([0x82, 0xff, 0, 0, 0, 0, 0, 0x10, 0, 0, 0, 0, 0, 0]));
    for (let index = 0; index < 8000 && pair.client.ws.readyState === WebSocket.OPEN; index += 1) {
      socket.write("x");
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect((await pair.client.closed).code).toBe(1008);
  }, 20_000);

  it("keeps a slow phone when another address fills the memory with waiting frames", async () => {
    const running = await start({
      trustProxy: true,
      maxTotalBufferedBytes: 16 * MIB,
      maxBufferedBytes: 8 * MIB,
      limits: { socket: { ...roomy, messagesPerSecond: 10, burstMessages: 20 } },
    });
    const own = { "X-Forwarded-For": "192.0.2.1" };
    const daemon = await openDaemon(running, own);
    const slow = await openPair(running, daemon, own);
    slow.client.ws.pause();
    for (let index = 0; index < 16; index += 1) slow.data.ws.send("z".repeat(MIB / 2));

    const other = { "X-Forwarded-For": "198.51.100.1" };
    const otherDaemon = await openDaemon(running, other);
    const flood: Peer[] = [];
    for (let index = 0; index < 8; index += 1) {
      flood.push((await openPair(running, otherDaemon, other)).client);
    }
    for (const peer of flood) {
      for (let index = 0; index < 6000; index += 1) peer.ws.send("x");
    }
    await waitUntil(() => flood.some((peer) => peer.ws.readyState === WebSocket.CLOSED));
    await sleep(1500);
    expect(slow.data.ws.readyState).toBe(WebSocket.OPEN);
    slow.client.ws.terminate();
  }, 20_000);

  it.each([
    ["is not JSON", "{"],
    ["holds a wrong type", `{"month":"${new Date().toISOString().slice(0, 7)}","bytes":"9"}`],
  ])("forwards nothing and says why when the usage file %s", async (_, content) => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-relay-usage-"));
    const usageFile = join(tempDir, "usage.json");
    await writeFile(usageFile, content);
    const lines: string[] = [];
    const running = await start({ usageFile, log: (entry) => lines.push(String(entry["event"])) });
    const route = newRoute(running);
    const control = connect(`${route.base}&role=daemon&channel=control`, route.auth);
    expect(await control.closed).toEqual({ code: 1013, reason: "relay_transfer_limit" });
    expect(lines).toEqual(["usage_file_damaged", "monthly_transfer_limit_reached"]);
  });

  it("keeps refilling when the clock is set back", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const bucket = new TokenBucket(1, 5);
      vi.setSystemTime(Date.now() - 3_600_000);
      expect(bucket.tryTake(1)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shuts down while a connection has sent nothing", async () => {
    const running = await start();
    const socket = connectTcp(running.port, running.host);
    socket.on("error", () => {});
    await once(socket, "connect");
    relay = undefined;
    const outcome = await Promise.race([
      running.close().then(() => "closed"),
      sleep(3000, "still open"),
    ]);
    socket.destroy();
    expect(outcome).toBe("closed");
  });

  const unlimited = { ...roomy, messagesPerSecond: 10_000_000, burstMessages: 10_000_000 };

  it("drops a client that sends pings and never reads the pongs", async () => {
    const running = await start({
      maxBufferedBytes: 64 * 1024,
      limits: { socket: unlimited, route: unlimited, address: unlimited },
    });
    const daemon = await openDaemon(running);
    const pair = await openPair(running, daemon);
    pair.client.ws.pause();
    for (let index = 0; index < 100_000; index += 1) pair.client.ws.ping("p".repeat(125));
    await waitUntil(() => daemon.control.texts.some((text) => text.includes("disconnected")));
    pair.client.ws.terminate();
  }, 15_000);

  it.each([
    ["one sender", { maxBufferedBytes: 64 * 1024 }],
    ["all senders together", { maxTotalBufferedBytes: 64 * 1024 }],
  ])("drops a sender when the frames waiting for %s grow too large", async (_, caps) => {
    const running = await start({
      ...caps,
      limits: { socket: { ...roomy, messagesPerSecond: 10, burstMessages: 10 } },
    });
    const daemon = await openDaemon(running);
    const heavy = await openPair(running, daemon);
    const light = await openPair(running, daemon);
    for (let index = 0; index < 5000; index += 1) heavy.client.ws.send("x");
    await heavy.client.closed;
    light.client.ws.send("hello");
    await waitUntil(() => light.data.texts.length === 1);
  });

  it("does not slow terminal output and chat deltas", async () => {
    const running = await start();
    const daemon = await openDaemon(running);
    const pair = await openPair(running, daemon);
    const startedAt = Date.now();
    for (let index = 0; index < 3000; index += 1) pair.data.ws.send("x".repeat(100));
    await waitUntil(() => pair.client.texts.length === 3000);
    expect(Date.now() - startedAt).toBeLessThan(2000);
  }, 20_000);

  it("leaves part of the month for later days when one day is busy", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2030-04-01T00:00:00Z"));
      const budget = new TransferBudget(300e9);
      // Thirty days are left, so the first may use five thirtieths of the month.
      expect(budget.spend(50e9)).toBe(true);
      expect(budget.spend(1)).toBe(false);
      expect(budget.isSpent()).toBe(true);
      expect(budget.isMonthSpent()).toBe(false);
      vi.setSystemTime(new Date("2030-04-02T00:00:00Z"));
      expect(budget.isSpent()).toBe(false);
      expect(budget.spend(40e9)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a whole IPv6 /48 against one daily limit", () => {
    expect(quotaKey("2001:db8:1:2::/64")).toBe("2001:db8:1::/48");
    expect(quotaKey("203.0.113.5")).toBe("203.0.113.5");
  });

  it("says on the health check when it has stopped forwarding", async () => {
    const running = await start({ monthlyTransferBytes: 1 });
    const route = newRoute(running);
    const health = async () =>
      (await fetch(`http://${running.host}:${running.port}/healthz`)).json();
    expect(await health()).toMatchObject({ ok: true, forwarding: true });
    // The first message to a daemon is already more than the month allows.
    const control = connect(`${route.base}&role=daemon&channel=control`, route.auth);
    await waitUntil(() => control.texts.length > 0);
    expect(await health()).toMatchObject({ ok: true, forwarding: false });
  });

  it("keeps service on every day of the month when every day is used up", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const budget = new TransferBudget(500e9);
      const spentOn: number[] = [];
      for (let date = 1; date <= 31; date += 1) {
        vi.setSystemTime(new Date(`2030-01-${String(date).padStart(2, "0")}T12:00:00Z`));
        let spent = 0;
        while (budget.spend(1e8)) spent += 1e8;
        spentOn.push(spent);
      }
      // Half the even share (500 GB over 31 days) is kept for every day, the last one included.
      for (const spent of spentOn) expect(spent).toBeGreaterThanOrEqual(7.5e9);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets one address use only part of a small day", () => {
    expect(addressDayLimit(5e9, 80e9)).toBe(5e9);
    expect(addressDayLimit(5e9, 8e9)).toBe(8e8);
    // A tiny test budget still lets one address use it.
    expect(addressDayLimit(5e9, 2000)).toBe(1e8);
  });

  it("limits the connections of a whole IPv6 /48, not only of each /64", async () => {
    const running = await start({
      trustProxy: true,
      limits: { connectionsPerAddress: 2, connectionsPerNetwork: 3 },
    });
    await openDaemon(running, from("2001:db8:1:1::1"));
    await openDaemon(running, from("2001:db8:1:1::2"));
    await openDaemon(running, from("2001:db8:1:2::1"));
    const route = newRoute(running);
    const rejected = connect(`${route.base}&role=daemon&channel=control`, {
      ...route.auth,
      ...from("2001:db8:1:3::1"),
    });
    expect(await rejected.closed).toEqual({ code: 1013, reason: "network_connection_limit" });
    await openDaemon(running, from("2001:db8:2:1::1"));
  });

  it("keeps room for the phones of Macs that are already connected", async () => {
    const running = await start({ trustProxy: true, maxTotalConnections: 8 });
    const first = await openDaemon(running, from("203.0.113.1"));
    for (let index = 2; index <= 6; index += 1) await openDaemon(running, from(`203.0.113.${index}`));
    const route = newRoute(running);
    const rejected = connect(`${route.base}&role=daemon&channel=control`, {
      ...route.auth,
      ...from("203.0.113.7"),
    });
    expect(await rejected.closed).toEqual({ code: 1013, reason: "relay_capacity_exceeded" });
    const pair = await openPair(running, first, from("198.51.100.9"));
    pair.client.ws.send("hello");
    await waitUntil(() => pair.data.texts.length === 1);
  });

  it("tells the phone why when the Mac's address has used its day", async () => {
    const running = await start({ trustProxy: true, limits: { dailyBytesPerAddress: 2000 } });
    const daemon = await openDaemon(running, from("203.0.113.5"));
    const pair = await openPair(running, daemon, from("198.51.100.9"));
    pair.data.ws.send("a".repeat(1000));
    await waitUntil(() => pair.client.texts.length === 1);
    pair.data.ws.send("b".repeat(1000));
    expect(await pair.client.closed).toEqual({ code: 1013, reason: "address_transfer_limit" });

    const again = connect(`${daemon.base}&role=client`, from("198.51.100.9"));
    expect(await again.closed).toEqual({ code: 1013, reason: "address_transfer_limit" });
  });
});
