/**
 * Connection setup between two devices of a team. A host waits on a route, a
 * guest joins it, and the two exchange what WebRTC needs to connect directly.
 * Nothing else passes through, and nothing is stored or logged. Chats, files and
 * run output travel over the direct connection only.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import { WebSocket, WebSocketServer } from "ws";
import { deriveRelayRouteId, isPreimageRouteId } from "../route-auth.js";
import { admit, checkLimits, RequestWindow, type Limits } from "./budget.js";

export type { Limits } from "./budget.js";

export type SignalingSignal =
  | { kind: "offer" | "answer"; sdp: string }
  | { kind: "candidate"; candidate: string; sdpMid: string; sdpMLineIndex: number };

/**
 * A first join names the invite. A later one puts in `member` the private label
 * the host knows that membership by, not an ID anything else shows. Neither
 * admits anyone by itself.
 */
export type SignalingIdentity = { invite: string } | { member: string };

export type SignalingClientMessage =
  /** A host's first message. The secret proves the route is its own. */
  | { type: "wait"; secret: string; operator?: string }
  /** A guest's first message. */
  | ({ type: "join"; route: string; share: string; operator?: string } & SignalingIdentity)
  /** From a guest. */
  | { type: "signal"; signal: SignalingSignal }
  /** From a host. */
  | { type: "signal"; peer: string; signal: SignalingSignal };

export type SignalingRetryReason = "rate" | "connections" | "capacity" | "host_offline";

export type SignalingServerMessage =
  | { type: "waiting" }
  | { type: "joined" }
  | ({ type: "peer"; peer: string; share: string } & SignalingIdentity)
  | { type: "signal"; signal: SignalingSignal }
  | { type: "signal"; peer: string; signal: SignalingSignal }
  | { type: "gone"; peer: string }
  /** Followed by a close with code 1013. */
  | { type: "retry"; reason: SignalingRetryReason; retryAfterMs: number };

export interface SignalingOptions {
  /** Route IDs of the operator's own secrets. Whoever proves one is exempt from `Limits`. */
  operators?: readonly string[];
  /** A connection that has not said what it wants by then is dropped. */
  helloMs?: number;
  /** How long a guest has to finish setting up its direct connection. */
  sessionMs?: number;
  heartbeatMs?: number;
  /** Sockets of any kind, operators included. */
  maxSockets?: number;
}

export interface Signaling {
  port: number;
  close(): Promise<void>;
}

/** A description of a data channel with its candidates is a few KiB. */
const MAX_FRAME_BYTES = 16 * 1024;
/** What one side may send in one setup: a description and its candidates. */
const MAX_SESSION_FRAMES = 64;
const MAX_SESSION_BYTES = 24 * 1024;
/** Tiny pieces of one message cost far more memory than its bytes. A browser sends one. */
const MAX_FRAME_FRAGMENTS = 16;
const MAX_FRAME_CHUNKS = 256;
const MAX_UNSENT_BYTES = 1024 * 1024;
const RETRY_MS = 5000;
const CLOSE_GRACE_MS = 1000;
const MAX_MISSED_PONGS = 2;

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/*
 * A description reaches the other device as it is, so only what Electron's Chromium writes for a
 * lone data channel may be in one, in the form it writes it. That leaves no line or word for a
 * name, a note or another attribute. There is no relay (TURN) candidate type.
 */
const CANDIDATE =
  /^candidate:[0-9]{1,10} 1 (?:udp|UDP|tcp|TCP) [0-9]{1,10} (?<address>[^ ]{1,45}) [0-9]{1,5} typ (?:host|srflx|prflx)(?: raddr (?<related>[^ ]{1,45}) rport [0-9]{1,5})?(?: tcptype (?:active|passive|so))?(?: generation [0-9]{1,10})?(?: ufrag [A-Za-z0-9+/]{4})?(?: network-id [0-9]{1,5})?(?: network-cost [0-9]{1,5})?$/;
/** Chromium hides a local address behind a random name of this form. */
const HIDDEN_ADDRESS = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.local$/;
const CONNECTION_LINE = /^c=IN IP[46] (?<address>[^ ]{1,45})$/;
/** Each may appear once. Credentials and the certificate's hash have the lengths Chromium uses. */
const DESCRIPTION_LINES: readonly RegExp[] = [
  /^v=0$/,
  /^o=- [0-9]{1,20} [0-9]{1,10} IN IP4 127\.0\.0\.1$/,
  /^s=-$/,
  /^t=0 0$/,
  /^a=group:BUNDLE 0$/,
  /^a=extmap-allow-mixed$/,
  /^a=msid-semantic: WMS$/,
  /^m=application [0-9]{1,5} (?:UDP|TCP)\/DTLS\/SCTP webrtc-datachannel$/,
  /^a=ice-ufrag:[A-Za-z0-9+/]{4}$/,
  /^a=ice-pwd:[A-Za-z0-9+/]{24}$/,
  /^a=ice-options:trickle$/,
  /^a=fingerprint:sha-256 (?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/,
  /^a=setup:(?:actpass|active|passive)$/,
  /^a=mid:0$/,
  /^a=sctp-port:[0-9]{1,5}$/,
  /^a=max-message-size:[0-9]{1,10}$/,
  /^a=end-of-candidates$/,
];

type Fields = Record<string, unknown>;

interface Sent {
  frames: number;
  bytes: number;
  described: boolean;
}

interface Host {
  kind: "host";
  socket: WebSocket;
  route: string;
  guests: Map<string, Guest>;
}

interface Guest {
  kind: "guest";
  socket: WebSocket;
  peer: string;
  host: Host;
  fromGuest: Sent;
  fromHost: Sent;
  timer: ReturnType<typeof setTimeout>;
}

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` has exactly these fields. */
function only(value: Fields, ...names: string[]): boolean {
  return Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
}

const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);

/** An IP address, without the zone name that may follow one. */
const isAddress = (value: string): boolean => isIP(value) !== 0 && !value.includes("%");

function isCandidate(value: string): boolean {
  const { address, related } = CANDIDATE.exec(value)?.groups ?? {};
  if (address === undefined || (related !== undefined && !isAddress(related))) return false;
  return isAddress(address) || HIDDEN_ADDRESS.test(address);
}

function isDataChannelDescription(sdp: string): boolean {
  const lines = sdp.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines[0] !== "v=0") return false;
  const seen = new Set<RegExp>();
  for (const line of lines) {
    if (line.startsWith("a=candidate:")) {
      if (!isCandidate(line.slice(2))) return false;
      continue;
    }
    const address = CONNECTION_LINE.exec(line)?.groups?.["address"];
    const form =
      address !== undefined && isAddress(address)
        ? CONNECTION_LINE
        : DESCRIPTION_LINES.find((pattern) => pattern.test(line));
    if (!form || seen.has(form)) return false;
    seen.add(form);
  }
  // The one media section, which the forms above allow for a data channel only.
  return lines.some((line) => line.startsWith("m="));
}

/** A copy with the known fields only, or nothing. */
function readSignal(value: unknown): SignalingSignal | undefined {
  if (!isFields(value)) return;
  const { kind, sdp, candidate, sdpMid, sdpMLineIndex } = value;
  if (kind === "offer" || kind === "answer") {
    if (!only(value, "kind", "sdp") || typeof sdp !== "string" || !isDataChannelDescription(sdp)) return;
    return { kind, sdp };
  }
  if (kind !== "candidate" || !only(value, "kind", "candidate", "sdpMid", "sdpMLineIndex")) return;
  if (typeof candidate !== "string" || !isCandidate(candidate)) return;
  // The data channel's section is the only one there is.
  if (sdpMid !== "0" || sdpMLineIndex !== 0) return;
  return { kind, candidate, sdpMid, sdpMLineIndex };
}

/** Counts a frame against its side of a session and returns what may be passed on. */
function take(sent: Sent, value: unknown, describes: "offer" | "answer", bytes: number): SignalingSignal | undefined {
  sent.frames += 1;
  sent.bytes += bytes;
  if (sent.frames > MAX_SESSION_FRAMES || sent.bytes > MAX_SESSION_BYTES) return;
  const signal = readSignal(value);
  if (!signal || signal.kind === "candidate") return signal;
  if (signal.kind !== describes || sent.described) return;
  sent.described = true;
  return signal;
}

/** The route a secret proves, or nothing when it is not a secret. */
function routeOf(secret: unknown): string | undefined {
  if (typeof secret !== "string") return;
  try {
    return deriveRelayRouteId(secret);
  } catch {
    return;
  }
}

export async function startSignaling(
  port: number,
  limits: Limits,
  options: SignalingOptions = {},
): Promise<Signaling> {
  checkLimits(limits);
  const operators = new Set(options.operators);
  for (const operator of operators) {
    if (!isPreimageRouteId(operator)) throw new Error("An operator must be given as a route ID");
  }
  const helloMs = options.helloMs ?? 10_000;
  const sessionMs = options.sessionMs ?? 30_000;
  const maxSockets = options.maxSockets ?? limits.connections * 2;

  const roles = new Map<WebSocket, Host | Guest>();
  const hosts = new Map<string, Host>();
  /** Connections that count against `limits.connections`. */
  const counted = new Set<WebSocket>();
  const window = new RequestWindow();
  const missedPongs = new WeakMap<WebSocket, number>();
  let stopping = false;

  const send = (socket: WebSocket, message: SignalingServerMessage): void => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > MAX_UNSENT_BYTES) socket.terminate();
    else socket.send(JSON.stringify(message));
  };

  /** Forgets what a connection was, and tells the other side. */
  const leave = (socket: WebSocket): void => {
    counted.delete(socket);
    const role = roles.get(socket);
    if (!role) return;
    roles.delete(socket);
    if (role.kind === "guest") {
      clearTimeout(role.timer);
      if (role.host.guests.delete(role.peer) && !stopping) send(role.host.socket, { type: "gone", peer: role.peer });
      return;
    }
    if (hosts.get(role.route) === role) hosts.delete(role.route);
    const guests = [...role.guests.values()];
    role.guests.clear();
    if (!stopping) for (const guest of guests) retry(guest.socket, "host_offline", RETRY_MS);
  };

  const end = (socket: WebSocket, code: number, reason: string): void => {
    leave(socket);
    socket.close(code, reason);
    const timer = setTimeout(() => socket.terminate(), CLOSE_GRACE_MS);
    timer.unref();
    socket.once("close", () => clearTimeout(timer));
  };

  const retry = (socket: WebSocket, reason: SignalingRetryReason, retryAfterMs: number): void => {
    send(socket, { type: "retry", reason, retryAfterMs });
    end(socket, 1013, reason);
  };

  const invalid = (socket: WebSocket): void => end(socket, 1008, "invalid");

  /** Counts a request against the limits, or answers it with when to try again. */
  const admitted = (socket: WebSocket, operator: unknown, leaving: number): boolean => {
    const proven = routeOf(operator);
    if (proven !== undefined && operators.has(proven)) return true;
    const now = performance.now();
    const recent = window.count(now);
    if (!admit(counted.size - leaving, recent, limits)) {
      if (recent >= limits.perMinute) retry(socket, "rate", window.retryAfterMs(now));
      else retry(socket, "connections", RETRY_MS);
      return false;
    }
    window.add(now);
    counted.add(socket);
    return true;
  };

  const greet = (socket: WebSocket, message: Fields): void => {
    const { operator, ...request } = message;
    if (operator !== undefined && routeOf(operator) === undefined) return invalid(socket);

    if (request["type"] === "wait") {
      const route = routeOf(request["secret"]);
      if (!only(request, "type", "secret") || route === undefined) return invalid(socket);
      // A host back from a lost network replaces its own dead connection, even on a full server.
      const stale = hosts.get(route);
      if (!admitted(socket, operator, stale && counted.has(stale.socket) ? 1 : 0)) return;
      if (stale) end(stale.socket, 1000, "replaced");
      const host: Host = { kind: "host", socket, route, guests: new Map() };
      hosts.set(route, host);
      roles.set(socket, host);
      send(socket, { type: "waiting" });
      return;
    }

    const who = Object.hasOwn(request, "invite") ? "invite" : "member";
    const { route, share } = request;
    const id = request[who];
    if (
      request["type"] !== "join" ||
      !only(request, "type", "route", "share", who) ||
      typeof route !== "string" ||
      !isPreimageRouteId(route) ||
      !isId(share) ||
      !isId(id)
    ) {
      return invalid(socket);
    }
    if (!admitted(socket, operator, 0)) return;
    const host = hosts.get(route);
    if (!host) return retry(socket, "host_offline", RETRY_MS);
    const peer = randomUUID();
    const timer = setTimeout(() => end(socket, 1000, "expired"), sessionMs);
    timer.unref();
    const fresh = () => ({ frames: 0, bytes: 0, described: false });
    const guest: Guest = { kind: "guest", socket, peer, host, fromGuest: fresh(), fromHost: fresh(), timer };
    host.guests.set(peer, guest);
    roles.set(socket, guest);
    send(socket, { type: "joined" });
    send(host.socket, { type: "peer", peer, share, ...(who === "invite" ? { invite: id } : { member: id }) });
  };

  const fromGuest = (guest: Guest, message: Fields, bytes: number): void => {
    if (message["type"] !== "signal" || !only(message, "type", "signal")) return invalid(guest.socket);
    const signal = take(guest.fromGuest, message["signal"], "offer", bytes);
    if (!signal) return invalid(guest.socket);
    send(guest.host.socket, { type: "signal", peer: guest.peer, signal });
  };

  const fromHost = (host: Host, message: Fields, bytes: number): void => {
    const { type, peer } = message;
    if (type !== "signal" || !only(message, "type", "peer", "signal") || !isId(peer)) return invalid(host.socket);
    const guest = host.guests.get(peer);
    // It left while the host was answering.
    if (!guest) return;
    const signal = take(guest.fromHost, message["signal"], "answer", bytes);
    // Only this setup ends: the host's other guests keep their way in.
    if (!signal) return invalid(guest.socket);
    send(guest.socket, { type: "signal", signal });
  };

  const server = createServer({ headersTimeout: helloMs, requestTimeout: helloMs }, (_req, res) => {
    res.writeHead(404, { connection: "close" });
    res.end();
  });
  // Sockets that never become WebSockets are bounded too.
  server.maxConnections = maxSockets * 2;
  const wss = new WebSocketServer({
    server,
    path: "/signal",
    maxPayload: MAX_FRAME_BYTES,
    maxFragments: MAX_FRAME_FRAGMENTS,
    maxBufferedChunks: MAX_FRAME_CHUNKS,
  });

  // ws repeats the HTTP server's errors here, and unheard they would end the process. A failure to
  // listen is reported to the caller below.
  wss.on("error", () => {});

  wss.on("connection", (socket) => {
    // An unhandled error would end the process; ws closes the socket itself.
    socket.on("error", () => {});
    socket.on("close", () => leave(socket));
    socket.on("pong", () => missedPongs.set(socket, 0));
    if (wss.clients.size > maxSockets) return retry(socket, "capacity", RETRY_MS);

    const hello = setTimeout(() => {
      if (!roles.has(socket)) socket.terminate();
    }, helloMs);
    hello.unref();
    socket.once("close", () => clearTimeout(hello));

    socket.on("message", (data, isBinary) => {
      // Frames can still arrive after the server has started to close.
      if (socket.readyState !== WebSocket.OPEN) return;
      const frame = data as Buffer;
      let message: unknown;
      try {
        message = isBinary ? undefined : JSON.parse(frame.toString("utf8"));
      } catch {
        message = undefined;
      }
      if (!isFields(message)) return invalid(socket);
      const role = roles.get(socket);
      if (!role) greet(socket, message);
      else if (role.kind === "guest") fromGuest(role, message, frame.byteLength);
      else fromHost(role, message, frame.byteLength);
    });
  });

  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      const missed = missedPongs.get(socket) ?? 0;
      if (missed >= MAX_MISSED_PONGS) {
        socket.terminate();
        continue;
      }
      missedPongs.set(socket, missed + 1);
      if (socket.readyState === WebSocket.OPEN) socket.ping();
    }
  }, options.heartbeatMs ?? 25_000);
  heartbeat.unref();

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // Loopback only: there is no public deployment yet.
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  }).catch((error: unknown) => {
    clearInterval(heartbeat);
    throw error;
  });

  const address = server.address();
  const shutDown = async (): Promise<void> => {
    stopping = true;
    clearInterval(heartbeat);
    const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    // Plain HTTP connections would hold the server open; upgraded sockets are not affected.
    server.closeAllConnections();
    for (const socket of wss.clients) end(socket, 1012, "restarting");
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await serverClosed;
  };
  let closed: Promise<void> | undefined;

  return {
    port: typeof address === "object" && address ? address.port : port,
    close: () => (closed ??= shutDown()),
  };
}
