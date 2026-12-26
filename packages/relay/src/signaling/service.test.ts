import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type ClientOptions } from "ws";
import { deriveRelayRouteId, generateRelayRouteSecret } from "../route-auth.js";
import { admit, readLimits, RequestWindow, type Limits } from "./budget.js";
import { startSignaling, type Signaling, type SignalingOptions } from "./service.js";

type Message = Record<string, any>;

const sdp = (...extra: string[]) =>
  [
    "v=0",
    "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    "a=ice-ufrag:abcd",
    "a=ice-pwd:abcdefghijklmnopqrstuvwx",
    "a=mid:0",
    "a=sctp-port:5000",
    ...extra,
    "",
  ].join("\r\n");
const offer = { kind: "offer", sdp: sdp() };
const answer = { kind: "answer", sdp: sdp("a=setup:active") };
const candidate = {
  kind: "candidate",
  candidate: "candidate:842163049 1 udp 1677729535 192.0.2.7 50000 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag ab+/",
  sdpMid: "0",
  sdpMLineIndex: 0,
};
const relayCandidate = "candidate:1 1 udp 41885439 192.0.2.9 3478 typ relay raddr 0.0.0.0 rport 0";

const servers: Signaling[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const server of servers.splice(0)) await server.close();
});

async function start(limits: Partial<Limits> = {}, options?: SignalingOptions): Promise<Signaling> {
  const server = await startSignaling(0, { connections: 50, perMinute: 1000, ...limits }, options);
  servers.push(server);
  return server;
}

async function connect(server: Signaling, options?: ClientOptions) {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/signal`, options);
  sockets.push(socket);
  const inbox: Message[] = [];
  let wake = () => {};
  let code: number | undefined;
  socket.on("message", (data) => {
    inbox.push(JSON.parse(String(data)) as Message);
    wake();
  });
  const closed = new Promise<number>((resolve) => {
    socket.once("close", (status) => {
      code = status;
      wake();
      resolve(status);
    });
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  socket.on("error", () => {});
  return {
    socket,
    closed,
    send: (value: unknown) => socket.send(JSON.stringify(value)),
    async next(): Promise<Message> {
      while (inbox.length === 0) {
        if (code !== undefined) throw new Error(`closed with ${code} before the expected message`);
        await new Promise<void>((resolve) => (wake = resolve));
      }
      return inbox.shift()!;
    },
  };
}

async function host(server: Signaling, secret = generateRelayRouteSecret(), extra: Message = {}) {
  const client = await connect(server);
  client.send({ type: "wait", secret, ...extra });
  expect(await client.next()).toEqual({ type: "waiting" });
  return { ...client, secret, route: deriveRelayRouteId(secret) };
}

const invitation = (route: string, share = "share-1", invite = "invite-1") => ({
  type: "join",
  route,
  share,
  invite,
});

async function pair(server: Signaling) {
  const owner = await host(server);
  const guest = await connect(server);
  guest.send(invitation(owner.route));
  expect(await guest.next()).toEqual({ type: "joined" });
  const announced = await owner.next();
  return { owner, guest, peer: announced.peer as string };
}

describe("signaling budget", () => {
  it("limits live use rather than project count", () => {
    const limits = { connections: 2, perMinute: 3 };
    expect(admit(1, 2, limits)).toBe(true);
    expect(admit(2, 0, limits)).toBe(false);
    expect(admit(0, 3, limits)).toBe(false);
  });

  it("counts a request for exactly one rolling minute", () => {
    const window = new RequestWindow();
    window.add(1_000);
    window.add(31_000);
    expect(window.count(60_999)).toBe(2);
    expect(window.retryAfterMs(60_999)).toBe(1);
    expect(window.count(61_000)).toBe(1);
    expect(window.retryAfterMs(61_000)).toBe(30_000);
    expect(window.count(91_000)).toBe(0);
  });

  it("starts only from limits that were both written out", () => {
    const connections = "GOMSOON_SIGNALING_TEST_CONNECTIONS";
    const perMinute = "GOMSOON_SIGNALING_TEST_PER_MINUTE";
    expect(readLimits({ [connections]: "2", [perMinute]: "3" })).toEqual({ connections: 2, perMinute: 3 });
    expect(() => readLimits({})).toThrow(connections);
    expect(() => readLimits({ [connections]: "2" })).toThrow(perMinute);
    for (const value of ["", "0", "-1", "1.5", "many", "Infinity"]) {
      expect(() => readLimits({ [connections]: value, [perMinute]: "3" })).toThrow(connections);
    }
  });
});

describe("signaling connection setup", () => {
  it("passes an offer, an answer and candidates between a waiting host and an invited guest", async () => {
    const server = await start();
    const owner = await host(server);
    const guest = await connect(server);

    guest.send(invitation(owner.route));
    expect(await guest.next()).toEqual({ type: "joined" });
    const announced = await owner.next();
    expect(announced).toEqual({ type: "peer", peer: expect.any(String), share: "share-1", invite: "invite-1" });

    guest.send({ type: "signal", signal: offer });
    guest.send({ type: "signal", signal: candidate });
    expect(await owner.next()).toEqual({ type: "signal", peer: announced.peer, signal: offer });
    expect(await owner.next()).toEqual({ type: "signal", peer: announced.peer, signal: candidate });

    owner.send({ type: "signal", peer: announced.peer, signal: answer });
    owner.send({ type: "signal", peer: announced.peer, signal: candidate });
    expect(await guest.next()).toEqual({ type: "signal", signal: answer });
    expect(await guest.next()).toEqual({ type: "signal", signal: candidate });

    guest.socket.close();
    expect(await owner.next()).toEqual({ type: "gone", peer: announced.peer });
  });

  it("passes on a candidate that hides its address behind a multicast name", async () => {
    const server = await start();
    const { owner, guest, peer } = await pair(server);
    const hidden = {
      ...candidate,
      candidate: "candidate:1 1 UDP 2122260223 1f0e2d3c-4b5a-4687-9877-665544332211.local 50000 typ host",
    };

    guest.send({ type: "signal", signal: hidden });

    expect(await owner.next()).toEqual({ type: "signal", peer, signal: hidden });
  });

  it("names a returning member instead of an invite", async () => {
    const server = await start();
    const owner = await host(server);
    const guest = await connect(server);

    guest.send({ type: "join", route: owner.route, share: "share-1", member: "member-7" });

    expect(await guest.next()).toEqual({ type: "joined" });
    expect(await owner.next()).toEqual({ type: "peer", peer: expect.any(String), share: "share-1", member: "member-7" });
  });

  it("asks a guest to retry when no host is waiting on the route", async () => {
    const server = await start();
    const guest = await connect(server);

    guest.send(invitation(deriveRelayRouteId(generateRelayRouteSecret())));

    expect(await guest.next()).toEqual({ type: "retry", reason: "host_offline", retryAfterMs: expect.any(Number) });
    expect(await guest.closed).toBe(1013);
  });

  it("tells a guest to retry when the host leaves mid setup", async () => {
    const server = await start();
    const { owner, guest } = await pair(server);

    owner.socket.close();

    expect(await guest.next()).toMatchObject({ type: "retry", reason: "host_offline" });
    expect(await guest.closed).toBe(1013);
  });

  it.each([
    ["carries the invite secret", { secret: "s".repeat(43) }],
    ["claims its own privilege", { operator: true }],
    ["carries extra content", { name: "Dev" }],
    ["names both an invite and a member", { member: "member-1" }],
    ["has a share that is not an ID", { share: "/Users/dev/project" }],
  ])("refuses a join that %s, telling the host nothing", async (_case, extra) => {
    const server = await start();
    const owner = await host(server);
    const bad = await connect(server);

    bad.send({ ...invitation(owner.route), ...extra });
    expect(await bad.closed).toBe(1008);

    const good = await connect(server);
    good.send(invitation(owner.route, "share-2", "invite-2"));
    expect(await owner.next()).toMatchObject({ type: "peer", share: "share-2" });
  });

  it("lets only the holder of a route's secret wait on it", async () => {
    const server = await start();
    const owner = await host(server);
    const intruder = await connect(server);

    intruder.send({ type: "wait", secret: owner.route });

    expect(await intruder.closed).toBe(1008);
    const guest = await connect(server);
    guest.send(invitation(owner.route));
    expect(await owner.next()).toMatchObject({ type: "peer" });
  });
});

describe("signaling is not a payload relay", () => {
  it.each<[string, unknown]>([
    ["a chat message", { type: "chat", text: "hello" }],
    ["a payload in a field of its own", { type: "signal", signal: offer, data: "aGVsbG8=" }],
    ["a payload inside a signal", { type: "signal", signal: { ...offer, data: "aGVsbG8=" } }],
    ["a signal of another kind", { type: "signal", signal: { kind: "file", sdp: sdp() } }],
    ["free text as a description", { type: "signal", signal: { kind: "offer", sdp: "hello" } }],
    ["an answer from a guest", { type: "signal", signal: answer }],
    ["a media stream", { type: "signal", signal: { kind: "offer", sdp: sdp("m=audio 9 UDP/TLS/RTP/SAVPF 111") } }],
    ["a relayed address in a description", { type: "signal", signal: { kind: "offer", sdp: sdp(`a=${relayCandidate}`) } }],
    ["a relayed candidate", { type: "signal", signal: { ...candidate, candidate: relayCandidate } }],
    ["free text as a candidate", { type: "signal", signal: { ...candidate, candidate: "here is a file" } }],
  ])("refuses %s", async (_case, frame) => {
    const server = await start();
    const { owner, guest, peer } = await pair(server);

    guest.send(frame);

    expect(await guest.closed).toBe(1008);
    // The next thing the host hears is that the guest is gone, so nothing was passed on.
    expect(await owner.next()).toEqual({ type: "gone", peer });
  });

  it("refuses binary frames", async () => {
    const server = await start();
    const { owner, guest, peer } = await pair(server);

    guest.socket.send(Buffer.from(JSON.stringify({ type: "signal", signal: offer })));

    expect(await guest.closed).toBe(1008);
    expect(await owner.next()).toEqual({ type: "gone", peer });
  });

  it("cuts off a frame larger than any connection description", async () => {
    const server = await start();
    const { owner, guest, peer } = await pair(server);

    guest.send({ type: "signal", signal: { kind: "offer", sdp: sdp(`a=x:${"a".repeat(20_000)}`) } });

    expect(await guest.closed).toBe(1009);
    expect(await owner.next()).toEqual({ type: "gone", peer });
  });

  it("cuts off a frame that arrives in many small pieces", async () => {
    const server = await start();
    const { owner, guest, peer } = await pair(server);

    const frame = JSON.stringify({ type: "signal", signal: offer });
    for (let at = 0; at < 20; at += 1) guest.socket.send(frame.slice(at, at + 1), { fin: false });
    guest.socket.send(frame.slice(20), { fin: true });

    expect(await guest.closed).toBe(1008);
    expect(await owner.next()).toEqual({ type: "gone", peer });
  });

  it("passes on one description per side", async () => {
    const server = await start();
    const { owner, guest, peer } = await pair(server);

    guest.send({ type: "signal", signal: offer });
    guest.send({ type: "signal", signal: offer });

    expect(await guest.closed).toBe(1008);
    expect(await owner.next()).toMatchObject({ type: "signal", peer });
    expect(await owner.next()).toEqual({ type: "gone", peer });
  });

  it.each<[string, Message, number]>([
    ["frames", candidate, 64],
    ["bytes", { ...candidate, candidate: `${candidate.candidate}${" ext value".repeat(30)}` }, 50],
  ])("stops a session that sends too many %s", async (_case, signal, most) => {
    const server = await start();
    const { owner, guest, peer } = await pair(server);

    for (let sent = 0; sent <= 64; sent += 1) guest.send({ type: "signal", signal });

    expect(await guest.closed).toBe(1008);
    let passed = 0;
    while ((await owner.next()).type !== "gone") passed += 1;
    expect(passed).toBeGreaterThan(0);
    expect(passed).toBeLessThanOrEqual(most);
    expect(peer).toEqual(expect.any(String));
  });

  it.each<[string, unknown]>([
    ["an offer", offer],
    ["a relayed candidate", { ...candidate, candidate: relayCandidate }],
    ["a payload inside a signal", { ...answer, data: "aGVsbG8=" }],
  ])("ends only that session when the host sends %s", async (_case, signal) => {
    const server = await start();
    const { owner, guest, peer } = await pair(server);

    owner.send({ type: "signal", peer, signal });

    expect(await guest.closed).toBe(1008);
    await expect(guest.next()).rejects.toThrow("closed with 1008");
    expect(await owner.next()).toEqual({ type: "gone", peer });
    const later = await connect(server);
    later.send(invitation(owner.route));
    expect(await owner.next()).toMatchObject({ type: "peer" });
  });

  it("drops a signal for a guest that already left", async () => {
    const server = await start();
    const { owner, guest, peer } = await pair(server);
    guest.socket.close();
    expect(await owner.next()).toEqual({ type: "gone", peer });

    owner.send({ type: "signal", peer, signal: answer });

    const later = await connect(server);
    later.send(invitation(owner.route));
    expect(await owner.next()).toMatchObject({ type: "peer" });
  });
});

const waiting = async (server: Signaling, extra: Message = {}) => {
  const client = await connect(server);
  client.send({ type: "wait", secret: generateRelayRouteSecret(), ...extra });
  return { ...client, reply: await client.next() };
};

const busy = { type: "retry", reason: "connections", retryAfterMs: expect.any(Number) };
const tooOften = { type: "retry", reason: "rate", retryAfterMs: expect.any(Number) };

describe("signaling limits", () => {
  it("sets up 201 shared workspaces through one waiting host", async () => {
    const server = await start({ connections: 2 });
    const owner = await host(server);

    for (let share = 1; share <= 201; share += 1) {
      const guest = await connect(server);
      guest.send(invitation(owner.route, `share-${share}`));
      expect(await guest.next()).toEqual({ type: "joined" });
      expect(await owner.next()).toMatchObject({ type: "peer", share: `share-${share}` });
      guest.socket.close();
      expect(await owner.next()).toMatchObject({ type: "gone" });
    }
  });

  it("has no slots per address: a sixth and later host from one address may wait", async () => {
    const server = await start({ connections: 8 });

    for (let count = 1; count <= 8; count += 1) await host(server);

    expect((await waiting(server)).reply).toEqual(busy);
  });

  it("counts waiting hosts and joining guests as connections, and frees them on leaving", async () => {
    const server = await start({ connections: 2 });
    const { owner, guest } = await pair(server);
    const refused = await connect(server);
    refused.send(invitation(owner.route));
    expect(await refused.next()).toEqual(busy);
    expect(await refused.closed).toBe(1013);

    guest.socket.close();
    expect(await owner.next()).toMatchObject({ type: "gone" });

    const next = await connect(server);
    next.send(invitation(owner.route));
    expect(await next.next()).toEqual({ type: "joined" });
  });

  it("bounds a burst of invitations and reconnects within a rolling minute", async () => {
    const server = await start({ perMinute: 4 });
    const owner = await host(server);
    for (let invite = 1; invite <= 3; invite += 1) {
      const guest = await connect(server);
      guest.send(invitation(owner.route, "share-1", `invite-${invite}`));
      expect(await guest.next()).toEqual({ type: "joined" });
      guest.socket.close();
      await guest.closed;
    }

    const late = await connect(server);
    late.send({ type: "join", route: owner.route, share: "share-1", member: "member-1" });
    const answer = await late.next();
    expect(answer).toEqual(tooOften);
    expect(answer.retryAfterMs).toBeGreaterThan(50_000);
    expect(answer.retryAfterMs).toBeLessThanOrEqual(60_000);
    const back = await connect(server);
    back.send({ type: "wait", secret: owner.secret });
    expect(await back.next()).toEqual(tooOften);
    // A refused reconnect does not push out the registration that was there.
    expect(owner.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("does not count a refused request toward the minute", async () => {
    const server = await start({ connections: 1, perMinute: 2 });
    const owner = await host(server);
    expect((await waiting(server)).reply).toEqual(busy);
    owner.socket.close();
    await owner.closed;

    await expect.poll(async () => (await waiting(server)).reply).toEqual({ type: "waiting" });
  });

  it("lets a host replace its own stale connection on a full server", async () => {
    const server = await start({ connections: 1 });
    const first = await host(server);

    const second = await host(server, first.secret);

    expect(await first.closed).toBe(1000);
    expect(second.route).toBe(first.route);
  });
});

describe("signaling operator exception", () => {
  const operator = generateRelayRouteSecret();
  const operators = [deriveRelayRouteId(operator)];

  it("exempts whoever proves a configured operator secret from both limits", async () => {
    const server = await start({ connections: 1, perMinute: 1 }, { operators, maxSockets: 10 });
    const ordinary = await host(server);

    const exempt = await host(server, generateRelayRouteSecret(), { operator });
    const guest = await connect(server);
    guest.send({ ...invitation(exempt.route), operator });

    expect(await guest.next()).toEqual({ type: "joined" });
    expect(await exempt.next()).toMatchObject({ type: "peer" });
    expect(ordinary.socket.readyState).toBe(WebSocket.OPEN);
  });

  it.each([
    ["leaves the credential out to test as an ordinary user", {}],
    ["proves a secret that is not configured", { operator: generateRelayRouteSecret() }],
  ])("limits a client that %s", async (_case, extra) => {
    const server = await start({ connections: 1 }, { operators, maxSockets: 10 });
    await host(server);

    expect((await waiting(server, extra)).reply).toEqual(busy);
  });

  it("does not take the route ID of an operator as proof", async () => {
    const server = await start({ connections: 1 }, { operators, maxSockets: 10 });
    await host(server);
    const client = await connect(server);

    client.send({ type: "wait", secret: generateRelayRouteSecret(), operator: operators[0] });

    expect(await client.closed).toBe(1008);
  });

  it("still holds an operator to the physical ceiling", async () => {
    const server = await start({ connections: 1 }, { operators, maxSockets: 2 });
    await host(server, generateRelayRouteSecret(), { operator });
    await host(server, generateRelayRouteSecret(), { operator });

    const third = await connect(server);

    expect(await third.next()).toEqual({ type: "retry", reason: "capacity", retryAfterMs: expect.any(Number) });
    expect(await third.closed).toBe(1013);
  });

  it("refuses to start from an operator list that holds anything but route IDs", async () => {
    await expect(start({}, { operators: [operator] })).rejects.toThrow("route ID");
  });
});

describe("signaling lifetime", () => {
  it("drops a connection that never says what it wants", async () => {
    const server = await start({}, { helloMs: 30 });
    const silent = await connect(server);

    expect(await silent.closed).toBe(1006);
  });

  it("ends a setup that takes too long, keeping the host waiting", async () => {
    const server = await start({}, { sessionMs: 30 });
    const { owner, guest, peer } = await pair(server);

    expect(await guest.closed).toBe(1000);
    expect(await owner.next()).toEqual({ type: "gone", peer });
    expect(owner.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("frees the place of a host that stopped answering", async () => {
    const server = await start({ connections: 1 }, { heartbeatMs: 20 });
    const gone = await connect(server, { autoPong: false });
    gone.send({ type: "wait", secret: generateRelayRouteSecret() });
    expect(await gone.next()).toEqual({ type: "waiting" });

    expect(await gone.closed).toBe(1006);
    await host(server);
  });

  it("closes waiting and joining connections for a restart and stops listening", async () => {
    const server = await start();
    const { owner, guest } = await pair(server);

    const closing = server.close();

    expect(await owner.closed).toBe(1012);
    expect(await guest.closed).toBe(1012);
    await closing;
    await server.close();
    await expect(connect(server)).rejects.toThrow("ECONNREFUSED");
  });

  it("reports a port that is taken to its caller", async () => {
    const server = await start();

    await expect(startSignaling(server.port, { connections: 1, perMinute: 1 })).rejects.toThrow("EADDRINUSE");
  });

  it("writes nothing about what passed through", async () => {
    const written = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level));
    const out = vi.spyOn(process.stdout, "write");
    const err = vi.spyOn(process.stderr, "write");
    const server = await start();
    const { owner, guest, peer } = await pair(server);

    guest.send({ type: "signal", signal: offer });
    await owner.next();
    owner.send({ type: "signal", peer, signal: answer });
    await guest.next();
    guest.send({ type: "chat" });
    await guest.closed;
    await server.close();

    for (const spy of [...written, out, err]) expect(spy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
