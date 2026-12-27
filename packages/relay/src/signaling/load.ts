/**
 * Synthetic load on a signaling server of its own, on loopback only. Waiting,
 * joining and reconnecting are measured separately, each against a fresh server
 * in a child process, so that its CPU and memory are not mixed with the clients'.
 *
 * GOMSOON_SIGNALING_LOAD_HOSTS and GOMSOON_SIGNALING_LOAD_GUESTS set the size.
 */
import { fork, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import type { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { deriveRelayRouteId, generateRelayRouteSecret } from "../route-auth.js";
import type { Limits } from "./budget.js";
import { startSignaling, type SignalingClientMessage, type SignalingServerMessage } from "./service.js";

/** Fast enough to see several rounds of pings while idle. */
const HEARTBEAT_MS = 1000;
const IDLE_MS = 5000;
/** A step that takes this long has failed. */
const STEP_MS = 10_000;
/** Below the accept queue that systems allow by default. */
const SETUP_BATCH = 50;

interface Usage {
  cpuMs: number;
  rssBytes: number;
  peakRssBytes: number;
  heapBytes: number;
}

type ToServer = { do: "start"; limits: Limits } | { do: "usage" } | { do: "close" };
type FromServer = { port: number } | { usage: Usage } | { closed: true };

/** The child: one server, told what to do over IPC and closed the same way. */
function serve(): void {
  let close = async () => {};
  let peak = 0;
  const sample = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss());
  }, 20);
  const reply = (message: FromServer) => process.send?.(message);

  process.on("message", async (message: ToServer) => {
    if (message.do === "start") {
      const signaling = await startSignaling(0, message.limits, { heartbeatMs: HEARTBEAT_MS });
      close = signaling.close;
      reply({ port: signaling.port });
    } else if (message.do === "usage") {
      const cpu = process.cpuUsage();
      const { rss, heapUsed } = process.memoryUsage();
      peak = Math.max(peak, rss);
      reply({
        usage: { cpuMs: (cpu.user + cpu.system) / 1000, rssBytes: rss, peakRssBytes: peak, heapBytes: heapUsed },
      });
    } else {
      clearInterval(sample);
      await close();
      reply({ closed: true });
      process.disconnect();
    }
  });
  process.on("disconnect", () => {
    clearInterval(sample);
    void close();
  });
}

class Server {
  private constructor(
    private readonly child: ChildProcess,
    readonly port: number,
  ) {}

  static async start(limits: Limits): Promise<Server> {
    const child = fork(fileURLToPath(import.meta.url), ["serve"]);
    const started = Server.ask(child, { do: "start", limits });
    const { port } = (await started) as { port: number };
    return new Server(child, port);
  }

  private static ask(child: ChildProcess, message: ToServer): Promise<FromServer> {
    return new Promise((resolve, reject) => {
      const gone = () => reject(new Error("The server process ended"));
      child.once("exit", gone);
      child.once("message", (reply: FromServer) => {
        child.off("exit", gone);
        resolve(reply);
      });
      child.send(message);
    });
  }

  async usage(): Promise<Usage> {
    return ((await Server.ask(this.child, { do: "usage" })) as { usage: Usage }).usage;
  }

  async close(): Promise<void> {
    const exited = new Promise((resolve) => this.child.once("exit", resolve));
    await Server.ask(this.child, { do: "close" });
    await exited;
  }
}

/** Bytes on the wire, counted at the clients' TCP sockets. */
export class Traffic {
  private readonly sockets: Socket[] = [];

  add(socket: Socket): void {
    this.sockets.push(socket);
  }

  total(): { toServer: number; fromServer: number } {
    return {
      toServer: this.sockets.reduce((sum, socket) => sum + socket.bytesWritten, 0),
      fromServer: this.sockets.reduce((sum, socket) => sum + socket.bytesRead, 0),
    };
  }
}

interface Client {
  socket: WebSocket;
  send(message: SignalingClientMessage): void;
  /** The next message of this type; anything else that ends the wait is a failure. */
  expect<T extends SignalingServerMessage["type"]>(type: T): Promise<Extract<SignalingServerMessage, { type: T }>>;
}

async function connect(port: number, traffic: Traffic): Promise<Client> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/signal`, { handshakeTimeout: STEP_MS });
  const inbox: SignalingServerMessage[] = [];
  let wake = () => {};
  socket.on("upgrade", (response) => traffic.add(response.socket));
  socket.on("message", (data) => {
    inbox.push(JSON.parse(String(data)) as SignalingServerMessage);
    wake();
  });
  socket.on("close", () => wake());
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.on("error", reject);
  });
  return {
    socket,
    send: (message) => socket.send(JSON.stringify(message)),
    async expect<T extends SignalingServerMessage["type"]>(type: T) {
      const timer = setTimeout(() => socket.terminate(), STEP_MS);
      try {
        for (;;) {
          const message = inbox.shift();
          if (message) {
            if (message.type === "retry") throw new Error(message.reason);
            if (message.type === type) return message as Extract<SignalingServerMessage, { type: T }>;
            continue;
          }
          if (socket.readyState !== WebSocket.OPEN) throw new Error("closed");
          await new Promise<void>((resolve) => (wake = resolve));
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** About the size of what a browser produces for a lone data channel. */
const sdp = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "a=extmap-allow-mixed",
  "a=msid-semantic: WMS",
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
  "c=IN IP4 0.0.0.0",
  "a=ice-ufrag:abcd",
  "a=ice-pwd:abcdefghijklmnopqrstuvwx",
  "a=ice-options:trickle",
  `a=fingerprint:sha-256 ${Array(32).fill("AB").join(":")}`,
  "a=setup:actpass",
  "a=mid:0",
  "a=sctp-port:5000",
  "a=max-message-size:262144",
  "",
].join("\r\n");

const candidate = (index: number) => ({
  kind: "candidate" as const,
  candidate: `candidate:${index} 1 udp 2122260223 192.0.2.${index} 50000 typ host generation 0 ufrag abcd network-id 1`,
  sdpMid: "0",
  sdpMLineIndex: 0,
});
const CANDIDATES = [1, 2, 3, 4];

interface Host {
  secret: string;
  route: string;
  client: Client;
  /** Guests the server has said are gone. */
  departed: number;
}

/** Waits on a route and answers every offer as a host would. */
async function waitAsHost(port: number, traffic: Traffic, secret = generateRelayRouteSecret()): Promise<Host> {
  const client = await connect(port, traffic);
  client.send({ type: "wait", secret });
  await client.expect("waiting");
  const host: Host = { secret, route: deriveRelayRouteId(secret), client, departed: 0 };
  client.socket.on("message", (data) => {
    const message = JSON.parse(String(data)) as SignalingServerMessage;
    if (message.type === "gone") host.departed += 1;
    if (message.type !== "signal" || !("peer" in message) || message.signal.kind !== "offer") return;
    const { peer } = message;
    client.send({ type: "signal", peer, signal: { kind: "answer", sdp } });
    for (const index of CANDIDATES) client.send({ type: "signal", peer, signal: candidate(index) });
  });
  return host;
}

/** Hosts that are only the background of a run, opened a few at a time so that none is refused. */
export async function standingHosts(port: number, count: number, traffic = new Traffic()): Promise<Host[]> {
  const hosts: Host[] = [];
  while (hosts.length < count) {
    const batch = Math.min(SETUP_BATCH, count - hosts.length);
    hosts.push(...(await Promise.all(Array.from({ length: batch }, () => waitAsHost(port, traffic)))));
  }
  return hosts;
}

/** What a burst leaves to be waited for before its bytes are all on the wire. */
interface Guests {
  joined: number;
  closed: Promise<unknown>[];
}

/** One whole setup: join, offer and candidates out, answer and candidates back. */
async function setUp(
  port: number,
  traffic: Traffic,
  route: string,
  who: { invite: string } | { member: string },
  guests: Guests = { joined: 0, closed: [] },
) {
  const guest = await connect(port, traffic);
  guests.closed.push(new Promise((resolve) => guest.socket.once("close", resolve)));
  try {
    guest.send({ type: "join", route, share: "share-1", ...who });
    await guest.expect("joined");
    guests.joined += 1;
    guest.send({ type: "signal", signal: { kind: "offer", sdp } });
    for (const index of CANDIDATES) guest.send({ type: "signal", signal: candidate(index) });
    for (let received = 0; received <= CANDIDATES.length; received += 1) await guest.expect("signal");
  } finally {
    guest.socket.close();
  }
}

/** Runs all at once and keeps the time each one took, or why it failed. */
async function burst(count: number, run: (index: number) => Promise<unknown>) {
  const times: number[] = [];
  const failures: Record<string, number> = {};
  const started = performance.now();
  await Promise.all(
    Array.from({ length: count }, async (_, index) => {
      const at = performance.now();
      try {
        await run(index);
        times.push(performance.now() - at);
      } catch (error) {
        // A network error's message holds a port, so its code is what can be counted.
        const { code, message } = error as NodeJS.ErrnoException;
        const reason = code ?? message;
        failures[reason] = (failures[reason] ?? 0) + 1;
      }
    }),
  );
  const elapsedMs = performance.now() - started;
  times.sort((a, b) => a - b);
  const at = (share: number) => round(times[Math.min(times.length - 1, Math.floor(times.length * share))] ?? 0);
  return {
    requests: count,
    succeeded: times.length,
    failures,
    latencyMs: { p50: at(0.5), p95: at(0.95), max: at(1) },
    elapsedMs: round(elapsedMs),
  };
}

const round = (value: number) => Math.round(value * 10) / 10;
const mib = (bytes: number) => round(bytes / 1024 / 1024);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the server used since `before`. */
function cost(before: Usage, after: Usage) {
  return {
    serverCpuMs: round(after.cpuMs - before.cpuMs),
    serverRssMiB: { before: mib(before.rssBytes), after: mib(after.rssBytes), peak: mib(after.peakRssBytes) },
    serverHeapMiB: { before: mib(before.heapBytes), after: mib(after.heapBytes) },
  };
}

async function waiting(limits: Limits, count: number) {
  const server = await Server.start(limits);
  const traffic = new Traffic();
  const hosts: Host[] = [];
  const before = await server.usage();
  const requests = await burst(count, async () => hosts.push(await waitAsHost(server.port, traffic)));
  const settled = await server.usage();
  const bytes = traffic.total();
  await pause(IDLE_MS);
  const idle = await server.usage();
  const later = traffic.total();
  for (const host of hosts) host.client.socket.terminate();
  await server.close();
  return {
    ...requests,
    ...cost(before, settled),
    bytes,
    idle: {
      ms: IDLE_MS,
      heartbeatMs: HEARTBEAT_MS,
      serverCpuMs: round(idle.cpuMs - settled.cpuMs),
      bytes: { toServer: later.toServer - bytes.toServer, fromServer: later.fromServer - bytes.fromServer },
    },
  };
}

/**
 * Invitations arriving at once at hosts that are already waiting. The bytes are both sides of what
 * the server received and sent, from here until the hosts have heard that every guest is gone.
 * Pings that fall in that time are part of it.
 */
export async function inviteBurst(port: number, hosts: Host[], hostTraffic: Traffic, guestCount: number) {
  const guestTraffic = new Traffic();
  const guests: Guests = { joined: 0, closed: [] };
  const departed = () => hosts.reduce((sum, host) => sum + host.departed, 0);
  const departedBefore = departed();
  const before = hostTraffic.total();
  const requests = await burst(guestCount, (index) =>
    setUp(port, guestTraffic, hosts[index % hosts.length]!.route, { invite: `invite-${index}` }, guests),
  );
  await Promise.all(guests.closed);
  const deadline = performance.now() + STEP_MS;
  while (departed() - departedBefore < guests.joined && performance.now() < deadline) await pause(5);
  const after = hostTraffic.total();
  const guestBytes = guestTraffic.total();
  const hostBytes = { toServer: after.toServer - before.toServer, fromServer: after.fromServer - before.fromServer };
  return {
    ...requests,
    /** Above 0, the host side's bytes are not all counted. */
    unheardDepartures: guests.joined - (departed() - departedBefore),
    bytes: {
      toServer: guestBytes.toServer + hostBytes.toServer,
      fromServer: guestBytes.fromServer + hostBytes.fromServer,
    },
    guestBytes,
    hostBytes,
  };
}

async function joining(limits: Limits, hostCount: number, guestCount: number) {
  const server = await Server.start(limits);
  const hostTraffic = new Traffic();
  const hosts = await standingHosts(server.port, hostCount, hostTraffic);
  const before = await server.usage();
  const requests = await inviteBurst(server.port, hosts, hostTraffic, guestCount);
  const after = await server.usage();
  for (const host of hosts) host.client.socket.terminate();
  await server.close();
  return { waitingHosts: hostCount, ...requests, ...cost(before, after) };
}

async function reconnecting(limits: Limits, count: number) {
  const server = await Server.start(limits);
  const hosts = await standingHosts(server.port, count);
  const traffic = new Traffic();
  const before = await server.usage();
  // Every host is cut off without a closing handshake, then all of them come back at once.
  for (const host of hosts) host.client.socket.terminate();
  const back: Host[] = [];
  const requests = await burst(count, async (index) => {
    const host = await waitAsHost(server.port, traffic, hosts[index]!.secret);
    back.push(host);
    await setUp(server.port, traffic, host.route, { member: `member-${index}` });
  });
  const after = await server.usage();
  const bytes = traffic.total();
  for (const host of back) host.client.socket.terminate();
  await server.close();
  return { ...requests, ...cost(before, after), bytes };
}

/** A burst far past both limits, to see what refusing costs. */
async function refusing(count: number) {
  const limits = { connections: Math.ceil(count / 4), perMinute: Math.ceil(count / 2) };
  const server = await Server.start(limits);
  const traffic = new Traffic();
  const hosts: Host[] = [];
  const before = await server.usage();
  const requests = await burst(count, async () => hosts.push(await waitAsHost(server.port, traffic)));
  const after = await server.usage();
  const bytes = traffic.total();
  for (const host of hosts) host.client.socket.terminate();
  await server.close();
  return { limits, ...requests, ...cost(before, after), bytes };
}

function size(name: string, fallback: number): number {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

async function measure(): Promise<void> {
  const hosts = size("GOMSOON_SIGNALING_LOAD_HOSTS", 200);
  const guests = size("GOMSOON_SIGNALING_LOAD_GUESTS", 200);
  // Synthetic limits, wide enough that only the last run is ever refused.
  const wide = { connections: (hosts + guests) * 2, perMinute: (hosts + guests) * 4 };
  const report = {
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    limits: wide,
    waiting: await waiting(wide, hosts),
    joining: await joining(wide, hosts, guests),
    reconnecting: await reconnecting(wide, hosts),
    refusing: await refusing(hosts),
  };
  console.log(JSON.stringify(report, null, 2));
}

// Run as a program, not when its parts are imported.
const program = process.argv[1];
if (program && realpathSync(program) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "serve") serve();
  else await measure();
}
