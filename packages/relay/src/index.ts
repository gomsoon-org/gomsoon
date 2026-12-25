import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  isPreimageRouteId,
  parseAndVerifyRelayPreimageAuth,
} from "./route-auth.js";
import {
  addressDayLimit,
  clientAddress,
  DailyQuota,
  DEFAULT_LIMITS,
  quotaKey,
  Throttle,
  TokenBucket,
  TransferBudget,
  type RelayLimits,
} from "./limits.js";
import { PushRequestError, readPushMessage, type PushSender } from "./push.js";

export * from "./limits.js";
export * from "./push.js";
export * from "./e2ee.js";
export * from "./route-auth.js";

export interface RelayOptions {
  host?: string;
  port?: number;
  maxClientsPerRoute?: number;
  maxPayloadBytes?: number;
  maxBufferedBytes?: number;
  /**
   * Memory for unsent and waiting frames across all sockets, so that stalled peers and flooding
   * senders cannot use up the server's memory.
   */
  maxTotalBufferedBytes?: number;
  maxTotalConnections?: number;
  maxRoutes?: number;
  heartbeatIntervalMs?: number;
  limits?: Partial<RelayLimits>;
  /** Set only behind a reverse proxy, so limits apply to the address the proxy saw. */
  trustProxy?: boolean;
  /** Bytes forwarded per UTC month before the relay stops. Keep it below the server's allowance. */
  monthlyTransferBytes?: number;
  /** Keeps the month's count across restarts. */
  usageFile?: string;
  summaryIntervalMs?: number;
  /** Wakes phones. Without one, the relay only forwards. */
  pushSender?: PushSender;
  /** How long a push request, and then the push service, may take. */
  pushTimeoutMs?: number;
  /** Shown on the health check, so a deploy can tell that the new build is serving. */
  version?: string;
  /** Receives counts only. Entries never hold addresses, route IDs, tokens, or content. */
  log?: (entry: Record<string, unknown>) => void;
}

export interface RunningRelay {
  host: string;
  port: number;
  close(): Promise<void>;
}

interface MultiplexedClient {
  connectionId: string;
  clientWs: WebSocket;
  daemonDataWs?: WebSocket;
}

interface RouteBucket {
  /** Multiplexed daemon control socket (channel=control). */
  controlDaemon?: WebSocket;
  controlAddress?: string;
  throttle: Throttle;
  /** Multiplexed 1:1 client entries keyed by connectionId. */
  multiplexedClients: Map<string, MultiplexedClient>;
}

const CONNECTION_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;
const MAX_CONTROL_MESSAGE_BYTES = 4096;
const REJECT_TERMINATE_GRACE_MS = 1000;
/** On a slow link a pong waits behind data sent before the ping, so one late pong is not a dead peer. */
const MAX_UNANSWERED_PINGS = 3;
/** What a frame costs on the wire beyond its payload: WebSocket, TLS, and TCP headers. */
const FRAME_OVERHEAD_BYTES = 100;
/** Payload share added for the TCP and TLS headers of the packets a large frame is split into. */
const PACKET_OVERHEAD_RATIO = 0.05;
/**
 * Every TCP read and every fragment of an unfinished message is kept as its own buffer, which
 * costs far more memory than its payload when they are tiny. These bound the pieces of one
 * message; a message of maxPayloadBytes sent normally stays far below both.
 */
const MAX_MESSAGE_CHUNKS = 4096;
const MAX_MESSAGE_FRAGMENTS = 256;
/** Memory one queued frame takes beyond its payload, so that tiny frames are not free. */
const QUEUED_FRAME_MEMORY_BYTES = 512;
const BUFFER_SWEEP_INTERVAL_MS = 1000;
const DEFAULT_MONTHLY_TRANSFER_BYTES = 500_000_000_000;
const SAVE_USAGE_INTERVAL_MS = 10_000;
const DEFAULT_PUSH_TIMEOUT_MS = 10_000;
/** Push requests handled at once, so that a slow push service cannot pile them up in memory. */
const MAX_PUSHES_AT_ONCE = 256;

interface AddressState {
  connections: number;
  attempts: TokenBucket;
  pushes: TokenBucket;
  throttle: Throttle;
}

interface NetworkPushes {
  rate: TokenBucket;
  inProgress: number;
}

interface Frame {
  bytes: number;
  throttles: Throttle[];
  handle: () => void;
}

/** Frames of a sender that is over a limit, waiting their turn. */
interface Held {
  frames: Frame[];
  /** Memory the frames take. */
  bytes: number;
  timer?: ReturnType<typeof setTimeout>;
}

function createConnectionId(): string {
  return `conn_${randomBytes(12).toString("base64url")}`;
}

function rawDataByteLength(data: Parameters<WebSocket["send"]>[0]): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) return data.reduce((sum, buf) => sum + buf.byteLength, 0);
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (data instanceof ArrayBuffer) return data.byteLength;
  return 0;
}

function closeWithGraceTerminate(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason.slice(0, 120));
  } catch {
    ws.terminate();
    return;
  }
  const timer = setTimeout(() => {
    if (ws.readyState !== WebSocket.CLOSED) {
      ws.terminate();
    }
  }, REJECT_TERMINATE_GRACE_MS);
  timer.unref();
}

export async function startRelay(options: RelayOptions = {}): Promise<RunningRelay> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8787;
  const maxClientsPerRoute = options.maxClientsPerRoute ?? 8;
  const maxPayloadBytes = options.maxPayloadBytes ?? 1024 * 1024;
  const maxBufferedBytes = options.maxBufferedBytes ?? 4 * 1024 * 1024;
  // Each connection can also hold one unfinished frame of up to maxPayloadBytes, which is what
  // bounds the number of connections a server with 1 GB of memory can take.
  const maxTotalBufferedBytes = options.maxTotalBufferedBytes ?? 128 * 1024 * 1024;
  const maxTotalConnections = options.maxTotalConnections ?? 512;
  const maxRoutes = options.maxRoutes ?? 512;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25_000;
  const limits: RelayLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const trustProxy = options.trustProxy ?? false;
  const log =
    options.log ??
    ((entry: Record<string, unknown>) =>
      console.log(JSON.stringify({ time: new Date().toISOString(), ...entry })));
  const budget = new TransferBudget(
    options.monthlyTransferBytes ?? DEFAULT_MONTHLY_TRANSFER_BYTES,
    options.usageFile,
  );
  const daily = new DailyQuota();
  /** Connections held by each IPv6 /48 (an IPv4 address counts as its own network). */
  const networkConnections = new Map<string, number>();
  const networkPushes = new Map<string, NetworkPushes>();
  // New Macs may fill only part of the total, so the phones of Macs already here can still connect.
  const maxControlConnections = maxTotalConnections - Math.floor(maxTotalConnections / 4);

  const routes = new Map<string, RouteBucket>();
  const unansweredPings = new WeakMap<WebSocket, number>();
  const admittedSockets = new Set<WebSocket>();
  const addresses = new Map<string, AddressState>();
  const held = new Map<WebSocket, Held>();
  const socketAddresses = new WeakMap<WebSocket, string>();
  let heldBytes = 0;
  /** Frames handed to a socket and not yet written out. */
  const unsent = new WeakMap<WebSocket, number>();
  const rejected: Record<string, number> = {};
  let slowed = 0;
  let pushes = 0;
  let pushesInProgress = 0;
  let loggedLimit = "";

  const countRejection = (reason: string): void => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  };

  /** Logs once for each month, or day, in which forwarding stops. */
  const logTransferLimit = (): void => {
    const monthly = budget.isMonthSpent();
    const event = monthly ? "monthly_transfer_limit_reached" : "daily_transfer_limit_reached";
    const period = `${event} ${new Date().toISOString().slice(0, monthly ? 7 : 10)}`;
    if (period === loggedLimit) return;
    loggedLimit = period;
    log({ event });
  };

  const frameBytes = (payloadBytes: number): number =>
    Math.ceil(payloadBytes * (1 + PACKET_OVERHEAD_RATIO)) + FRAME_OVERHEAD_BYTES;

  /** Memory a socket's unsent frames take. */
  const unsentBytes = (ws: WebSocket): number =>
    ws.bufferedAmount + (unsent.get(ws) ?? 0) * QUEUED_FRAME_MEMORY_BYTES;

  /** Sends a frame, or cuts off a peer that has left too much unread. */
  const write = (ws: WebSocket, bytes: number, send: (written: () => void) => void): boolean => {
    if (unsentBytes(ws) + bytes > maxBufferedBytes) {
      ws.terminate();
      return false;
    }
    unsent.set(ws, (unsent.get(ws) ?? 0) + 1);
    try {
      send(() => unsent.set(ws, (unsent.get(ws) ?? 1) - 1));
    } catch {
      ws.terminate();
      return false;
    }
    return true;
  };

  const addressLimit = () =>
    addressDayLimit(limits.dailyBytesPerAddress, budget.dayShareBytes());

  /** Counts a frame the relay is about to send. Returns why it may not, if it may not. */
  const spendTransfer = (address: string, payloadBytes: number) => {
    const bytes = frameBytes(payloadBytes);
    if (!daily.spend(quotaKey(address), bytes, addressLimit())) return "address_transfer_limit";
    if (!budget.spend(bytes)) {
      logTransferLimit();
      return "relay_transfer_limit";
    }
    return null;
  };

  const spentLimit = (address: string) => {
    if (daily.isSpent(quotaKey(address), addressLimit())) return "address_transfer_limit";
    if (!budget.isSpent()) return null;
    logTransferLimit();
    return "relay_transfer_limit";
  };

  const reject = (ws: WebSocket, code: number, reason: string): void => {
    countRejection(reason);
    closeWithGraceTerminate(ws, code, reason);
  };

  const addressState = (address: string): AddressState => {
    let state = addresses.get(address);
    if (!state) {
      state = {
        connections: 0,
        attempts: new TokenBucket(limits.connectAttemptsPerSecond, limits.connectAttemptBurst),
        pushes: new TokenBucket(limits.pushesPerSecond, limits.pushBurst),
        throttle: new Throttle(limits.address),
      };
      addresses.set(address, state);
    }
    return state;
  };

  const pushesOf = (network: string): NetworkPushes => {
    let state = networkPushes.get(network);
    if (!state) {
      state = {
        rate: new TokenBucket(limits.networkPushesPerSecond, limits.networkPushBurst),
        inProgress: 0,
      };
      networkPushes.set(network, state);
    }
    return state;
  };

  const routesHeldBy = (address: string): number => {
    let held = 0;
    for (const bucket of routes.values()) {
      if (bucket.controlDaemon && bucket.controlAddress === address) held += 1;
    }
    return held;
  };

  const forget = (ws: WebSocket): void => {
    const waiting = held.get(ws);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    heldBytes -= waiting.bytes;
    held.delete(ws);
  };

  const waitMsFor = (frame: Frame): number =>
    Math.max(...frame.throttles.map((throttle) => throttle.waitMs()));

  const pass = (frame: Frame): void => {
    for (const throttle of frame.throttles) throttle.take(frame.bytes);
    frame.handle();
  };

  const release = (ws: WebSocket, waiting: Held): void => {
    while (waiting.frames.length > 0 && ws.readyState === WebSocket.OPEN) {
      const waitMs = waitMsFor(waiting.frames[0]!);
      if (waitMs > 0) {
        waiting.timer = setTimeout(() => release(ws, waiting), waitMs);
        waiting.timer.unref();
        return;
      }
      const frame = waiting.frames.shift()!;
      const bytes = frame.bytes + QUEUED_FRAME_MEMORY_BYTES;
      waiting.bytes -= bytes;
      heldBytes -= bytes;
      pass(frame);
    }
    forget(ws);
    unansweredPings.set(ws, 0);
    ws.resume();
  };

  const cutOffForMemory = (ws: WebSocket): void => {
    countRejection("buffer_memory_limit");
    forget(ws);
    ws.terminate();
  };

  /**
   * When waiting and unsent frames together take too much memory, cuts off connections of the
   * address that takes the most, so that a flood does not cost other users their connections.
   */
  const sweepBuffers = (): void => {
    let total = 0;
    const byAddress = new Map<string, { bytes: number; sockets: Map<WebSocket, number> }>();
    for (const ws of wss.clients) {
      // A socket already cut off is about to release its memory.
      if (ws.readyState !== WebSocket.OPEN) continue;
      const bytes = unsentBytes(ws) + (held.get(ws)?.bytes ?? 0);
      const address = socketAddresses.get(ws) ?? "";
      let use = byAddress.get(address);
      if (!use) {
        use = { bytes: 0, sockets: new Map() };
        byAddress.set(address, use);
      }
      use.bytes += bytes;
      use.sockets.set(ws, bytes);
      total += bytes;
    }
    while (total > maxTotalBufferedBytes) {
      const heaviest = [...byAddress.values()].reduce((a, b) => (b.bytes > a.bytes ? b : a));
      const [ws, bytes] = [...heaviest.sockets].reduce((a, b) => (b[1] > a[1] ? b : a));
      heaviest.sockets.delete(ws);
      heaviest.bytes -= bytes;
      total -= bytes;
      cutOffForMemory(ws);
    }
  };

  /** Queues a frame of a sender that is over a limit, and cuts it off if too many are waiting. */
  const hold = (ws: WebSocket, waiting: Held, frame: Frame): void => {
    const bytes = frame.bytes + QUEUED_FRAME_MEMORY_BYTES;
    waiting.frames.push(frame);
    waiting.bytes += bytes;
    heldBytes += bytes;
    if (waiting.bytes > maxBufferedBytes) cutOffForMemory(ws);
    else if (heldBytes > maxTotalBufferedBytes) sweepBuffers();
  };

  /**
   * Handles a frame when its sender is within its limits. A sender over a limit is no longer read
   * from, and the frames already read wait their turn, so they never count against the route or
   * address faster than the sender may send. Only that sender waits, and nothing is dropped while
   * its connection stays open. A sender that closes first loses what was still waiting.
   */
  const pace = (ws: WebSocket, frame: Frame): void => {
    const queued = held.get(ws);
    if (queued) {
      hold(ws, queued, frame);
      return;
    }
    if (waitMsFor(frame) === 0) {
      pass(frame);
      return;
    }
    slowed += 1;
    ws.pause();
    const waiting: Held = { frames: [], bytes: 0 };
    held.set(ws, waiting);
    hold(ws, waiting, frame);
    if (held.has(ws)) release(ws, waiting);
  };

  const logSummary = (): void => {
    log({
      event: "summary",
      routes: routes.size,
      connections: admittedSockets.size,
      monthBytes: budget.usedBytes(),
      slowed,
      pushes,
      rejected: { ...rejected },
    });
    slowed = 0;
    pushes = 0;
    for (const reason of Object.keys(rejected)) delete rejected[reason];
  };

  const saveUsage = (): void => {
    try {
      budget.save();
    } catch (error) {
      log({ event: "usage_save_failed", code: (error as NodeJS.ErrnoException).code ?? "unknown" });
    }
  };

  const sendJsonSafe = (ws: WebSocket | undefined, payload: Record<string, unknown>): void => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const serialized = JSON.stringify(payload);
    const bytes = Buffer.byteLength(serialized);
    if (!budget.spend(frameBytes(bytes))) logTransferLimit();
    write(ws, bytes, (written) => ws.send(serialized, written));
  };

  const getOrCreateRoute = (routeId: string): RouteBucket | null => {
    let bucket = routes.get(routeId);
    if (!bucket) {
      if (routes.size >= maxRoutes) {
        return null;
      }
      bucket = { multiplexedClients: new Map(), throttle: new Throttle(limits.route) };
      routes.set(routeId, bucket);
    }
    return bucket;
  };

  const cleanupRoute = (routeId: string) => {
    const bucket = routes.get(routeId);
    if (bucket && !bucket.controlDaemon && bucket.multiplexedClients.size === 0) {
      routes.delete(routeId);
    }
  };

  const removeClient = (bucket: RouteBucket, entry: MultiplexedClient): void => {
    const removed = bucket.multiplexedClients.delete(entry.connectionId);
    if (entry.daemonDataWs && entry.daemonDataWs.readyState === WebSocket.OPEN) {
      closeWithGraceTerminate(entry.daemonDataWs, 1001, "client_disconnected");
    }
    if (removed) {
      sendJsonSafe(bucket.controlDaemon, { type: "disconnected", connectionId: entry.connectionId });
    }
  };

  /**
   * When a route is full, closes the client with the most unanswered pings (at least one, oldest
   * on a tie, excluding paused sockets that cannot read their pong yet) and notifies the daemon so
   * a reconnecting phone does not wait for the fourth heartbeat. Returns true if a slot was freed.
   */
  const evictStaleClient = (bucket: RouteBucket): boolean => {
    let victim: MultiplexedClient | undefined;
    let maxUnanswered = 0;
    for (const candidate of bucket.multiplexedClients.values()) {
      if (candidate.clientWs.isPaused) continue;
      const unanswered = unansweredPings.get(candidate.clientWs) ?? 0;
      if (unanswered > maxUnanswered) {
        maxUnanswered = unanswered;
        victim = candidate;
      }
    }
    if (!victim) return false;
    removeClient(bucket, victim);
    closeWithGraceTerminate(victim.clientWs, 1001, "stale_client_evicted");
    return true;
  };

  const forwardWithBackpressure = (
    targetWs: WebSocket | undefined,
    sourceWs: WebSocket,
    data: Parameters<WebSocket["send"]>[0],
    isBinary: boolean,
    sourceAddress: string,
  ) => {
    if (!targetWs || targetWs.readyState !== WebSocket.OPEN) return;
    const incomingBytes = rawDataByteLength(data);
    const refusal = spendTransfer(sourceAddress, incomingBytes);
    if (refusal) {
      reject(sourceWs, 1013, refusal);
      closeWithGraceTerminate(targetWs, 1013, refusal);
      return;
    }
    // A stalled target is terminated at once to reclaim its send buffer, and the source is told.
    const sent = write(targetWs, incomingBytes, (written) =>
      targetWs.send(data, { binary: isBinary }, written),
    );
    if (!sent && sourceWs.readyState === WebSocket.OPEN) {
      closeWithGraceTerminate(sourceWs, 1013, "backpressure_limit_exceeded");
    }
  };

  const pushTimeoutMs = options.pushTimeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS;

  const push = async (sender: PushSender, address: string, req: IncomingMessage): Promise<void> => {
    const network = pushesOf(quotaKey(address));
    if (
      network.inProgress >= limits.pushesPerNetwork ||
      !addressState(address).pushes.tryTake(1) ||
      !network.rate.tryTake(1)
    ) {
      throw new PushRequestError(429, "rate_limited");
    }
    if (pushesInProgress >= MAX_PUSHES_AT_ONCE) throw new PushRequestError(503, "relay_busy");
    pushesInProgress += 1;
    network.inProgress += 1;
    try {
      const message = await readPushMessage(req, pushTimeoutMs);
      const refusal = spendTransfer(address, message.token.length + message.data.length);
      if (refusal) throw new PushRequestError(503, refusal);
      const signal = AbortSignal.timeout(pushTimeoutMs);
      const result = await Promise.race([
        sender.send(message, signal).catch(() => "unavailable" as const),
        new Promise<"unavailable">((resolve) =>
          signal.addEventListener("abort", () => resolve("unavailable"), { once: true }),
        ),
      ]);
      if (result === "unregistered") throw new PushRequestError(410, "push_unregistered");
      if (result === "rejected") throw new PushRequestError(400, "push_rejected");
      if (result === "unavailable") throw new PushRequestError(502, "push_unavailable");
      pushes += 1;
    } finally {
      pushesInProgress -= 1;
      network.inProgress -= 1;
    }
  };

  const answerPush = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let status = 200;
    let body: object = { ok: true };
    try {
      const { pushSender } = options;
      if (!pushSender) throw new PushRequestError(503, "push_not_configured");
      // A web page can only send this type after asking, and nothing here answers that question.
      if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
        throw new PushRequestError(415, "invalid_push");
      }
      await push(pushSender, clientAddress(req, trustProxy), req);
    } catch (error) {
      const known = error instanceof PushRequestError;
      status = known ? error.status : 400;
      body = { error: known ? error.code : "invalid_push" };
      countRejection(known ? error.code : "invalid_push");
    }
    // A body that was not read to its end would be taken for the next request.
    if (!req.complete) res.setHeader("connection", "close");
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "POST" && req.url === "/push") {
      void answerPush(req, res);
      return;
    }
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "gomsoon-relay",
          version: options.version,
          // False once a transfer limit has stopped forwarding, so a monitor can tell.
          forwarding: !budget.isSpent(),
          push: options.pushSender !== undefined,
          activeRoutes: routes.size,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({
    server,
    path: "/relay",
    maxPayload: maxPayloadBytes,
    maxBufferedChunks: MAX_MESSAGE_CHUNKS,
    maxFragments: MAX_MESSAGE_FRAGMENTS,
    // Pongs are sent by hand, so that pings count against the limits like other frames.
    autoPong: false,
  });

  const heartbeatTimer =
    heartbeatIntervalMs > 0
      ? setInterval(() => {
          for (const ws of wss.clients) {
            // A paused socket cannot read its pong yet.
            if (ws.readyState !== WebSocket.OPEN || ws.isPaused) continue;
            const unanswered = unansweredPings.get(ws) ?? 0;
            if (unanswered >= MAX_UNANSWERED_PINGS) {
              ws.terminate();
              continue;
            }
            unansweredPings.set(ws, unanswered + 1);
            try {
              ws.ping();
            } catch {
              ws.terminate();
            }
          }
        }, heartbeatIntervalMs)
      : null;
  heartbeatTimer?.unref();

  const sweepTimer = setInterval(sweepBuffers, BUFFER_SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  const saveTimer = setInterval(saveUsage, SAVE_USAGE_INTERVAL_MS);
  saveTimer.unref();
  const summaryTimer = setInterval(
    () => {
      logSummary();
      for (const [address, state] of addresses) {
        if (state.connections === 0 && state.attempts.isFull() && state.pushes.isFull() && state.throttle.isIdle()) {
          addresses.delete(address);
        }
      }
      for (const [network, state] of networkPushes) {
        if (state.inProgress === 0 && state.rate.isFull()) networkPushes.delete(network);
      }
    },
    options.summaryIntervalMs ?? 10 * 60_000,
  );
  summaryTimer.unref();

  wss.on("connection", (ws, req) => {
    // Prevent uncaught error events (e.g. oversized frame RangeError) from crashing the relay process
    ws.on("error", () => {
      // ws automatically closes offending sockets; ignore process-level unhandled error
    });

    const address = clientAddress(req, trustProxy);
    socketAddresses.set(ws, address);
    const source = addressState(address);
    if (!source.attempts.tryTake(1)) {
      reject(ws, 1013, "rate_limited");
      return;
    }
    if (admittedSockets.size >= maxTotalConnections) {
      reject(ws, 1013, "relay_capacity_exceeded");
      return;
    }
    if (source.connections >= limits.connectionsPerAddress) {
      reject(ws, 1013, "address_connection_limit");
      return;
    }
    const network = quotaKey(address);
    if ((networkConnections.get(network) ?? 0) >= limits.connectionsPerNetwork) {
      reject(ws, 1013, "network_connection_limit");
      return;
    }
    const socketThrottle = new Throttle(limits.socket);
    const paced = (bucket: RouteBucket, bytes: number, handle: () => void) =>
      pace(ws, { bytes, handle, throttles: [socketThrottle, bucket.throttle, source.throttle] });

    const parsedUrl = new URL(req.url ?? "/relay", "http://localhost");
    const routeId = parsedUrl.searchParams.get("route") ?? "";
    const role = parsedUrl.searchParams.get("role") ?? "";
    const channel = parsedUrl.searchParams.get("channel") ?? "";
    const connectionIdParam = parsedUrl.searchParams.get("connectionId") ?? "";

    if (!isPreimageRouteId(routeId) || (role !== "daemon" && role !== "client")) {
      reject(ws, 1008, "invalid_route_or_role");
      return;
    }

    const admit = (bucket: RouteBucket) => {
      admittedSockets.add(ws);
      source.connections += 1;
      networkConnections.set(network, (networkConnections.get(network) ?? 0) + 1);
      unansweredPings.set(ws, 0);
      // Only protocol-level pong proves TCP read/write liveness (never reset in on("message"))
      ws.on("pong", (payload) => {
        unansweredPings.set(ws, 0);
        paced(bucket, payload.length, () => {});
      });
      ws.on("ping", (payload) => {
        paced(bucket, payload.length, () => {
          if (ws.readyState === WebSocket.OPEN && !spendTransfer(address, payload.length)) {
            write(ws, payload.length, (written) => ws.pong(payload, false, written));
          }
        });
      });
      ws.once("close", () => {
        admittedSockets.delete(ws);
        source.connections -= 1;
        const left = (networkConnections.get(network) ?? 1) - 1;
        if (left > 0) networkConnections.set(network, left);
        else networkConnections.delete(network);
        forget(ws);
      });
    };

    if (role === "daemon") {
      const authHeader = req.headers.authorization;
      const authResult = parseAndVerifyRelayPreimageAuth(routeId, authHeader);
      if (!authResult.ok) {
        reject(ws, 1008, authResult.reason);
        return;
      }

      // 1) Multiplexed daemon control channel
      if (channel === "control") {
        const existing = routes.get(routeId);
        const alreadyHeld = existing?.controlDaemon && existing.controlAddress === address;
        if (!alreadyHeld && routesHeldBy(address) >= limits.routesPerAddress) {
          reject(ws, 1013, "address_route_limit");
          return;
        }
        if (admittedSockets.size >= maxControlConnections) {
          reject(ws, 1013, "relay_capacity_exceeded");
          return;
        }
        const spent = spentLimit(address);
        if (spent) {
          reject(ws, 1013, spent);
          return;
        }
        const bucket = getOrCreateRoute(routeId);
        if (!bucket) {
          reject(ws, 1013, "relay_route_limit_exceeded");
          return;
        }
        admit(bucket);
        if (bucket.controlDaemon && bucket.controlDaemon.readyState === WebSocket.OPEN) {
          closeWithGraceTerminate(bucket.controlDaemon, 1012, "replaced_by_new_daemon");
        }
        bucket.controlDaemon = ws;
        bucket.controlAddress = address;

        // Send active client connectionIds so daemon opens 1:1 data sockets
        sendJsonSafe(ws, {
          type: "sync",
          connectionIds: Array.from(bucket.multiplexedClients.keys()),
        });

        const onControlMessage = (data: Parameters<WebSocket["send"]>[0]) => {
          if (rawDataByteLength(data) > MAX_CONTROL_MESSAGE_BYTES) {
            closeWithGraceTerminate(ws, 1009, "control_frame_too_large");
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.from(data as Buffer).toString("utf8")) as unknown;
            if (
              parsed &&
              typeof parsed === "object" &&
              !Array.isArray(parsed) &&
              (parsed as { type?: unknown }).type === "ping"
            ) {
              sendJsonSafe(ws, { type: "pong", ts: Date.now() });
            }
          } catch {
            // ignore non-control messages on control channel
          }
        };
        ws.on("message", (data) => {
          paced(bucket, rawDataByteLength(data), () => onControlMessage(data));
        });

        ws.on("close", () => {
          if (bucket.controlDaemon === ws) {
            bucket.controlDaemon = undefined;
          }
          cleanupRoute(routeId);
        });
        return;
      }

      // 2) Multiplexed daemon 1:1 data socket for a specific client connectionId
      if (connectionIdParam.length > 0) {
        if (!CONNECTION_ID_PATTERN.test(connectionIdParam)) {
          reject(ws, 1008, "invalid_connection_id");
          return;
        }
        const bucket = routes.get(routeId);
        const entry = bucket?.multiplexedClients.get(connectionIdParam);
        if (!bucket || !entry || entry.clientWs.readyState !== WebSocket.OPEN) {
          reject(ws, 1001, "client_not_connected");
          cleanupRoute(routeId);
          return;
        }
        const spent = spentLimit(address);
        if (spent) {
          reject(ws, 1013, spent);
          // The phone is waiting for this socket; tell it why instead of letting it time out.
          bucket.multiplexedClients.delete(connectionIdParam);
          closeWithGraceTerminate(entry.clientWs, 1013, spent);
          return;
        }
        admit(bucket);
        if (entry.daemonDataWs && entry.daemonDataWs.readyState === WebSocket.OPEN) {
          closeWithGraceTerminate(entry.daemonDataWs, 1012, "replaced_by_new_data_socket");
        }
        entry.daemonDataWs = ws;

        ws.on("message", (data, isBinary) => {
          paced(bucket, rawDataByteLength(data), () =>
            forwardWithBackpressure(entry.clientWs, ws, data, isBinary, address),
          );
        });

        ws.on("close", (code, reason) => {
          if (entry.daemonDataWs === ws) {
            entry.daemonDataWs = undefined;
            // Immediately free route client slot so a stalled/ignoring client cannot hold slots
            bucket.multiplexedClients.delete(connectionIdParam);
            if (entry.clientWs.readyState === WebSocket.OPEN) {
              const safeCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1001;
              closeWithGraceTerminate(entry.clientWs, safeCode, reason.toString("utf8"));
            }
          }
          cleanupRoute(routeId);
        });
        return;
      }

      reject(ws, 1008, "control_channel_required");
      return;
    }

    // role === "client": require an active authenticated daemon on this route so
    // unauthenticated clients can never allocate or exhaust global route buckets
    const bucket = routes.get(routeId);
    if (!bucket || !bucket.controlDaemon || bucket.controlDaemon.readyState !== WebSocket.OPEN) {
      reject(ws, 1001, "daemon_offline");
      return;
    }
    // The Mac's address is checked too, since its data socket would be refused.
    const spent =
      spentLimit(address) ?? (bucket.controlAddress ? spentLimit(bucket.controlAddress) : null);
    if (spent) {
      reject(ws, 1013, spent);
      return;
    }
    if (bucket.multiplexedClients.size >= maxClientsPerRoute && !evictStaleClient(bucket)) {
      reject(ws, 1013, "route_client_limit_reached");
      return;
    }

    admit(bucket);
    const connectionId = createConnectionId();
    const entry: MultiplexedClient = { connectionId, clientWs: ws };
    bucket.multiplexedClients.set(connectionId, entry);

    sendJsonSafe(bucket.controlDaemon, { type: "connected", connectionId });

    ws.on("message", (data, isBinary) => {
      paced(bucket, rawDataByteLength(data), () =>
        forwardWithBackpressure(entry.daemonDataWs, ws, data, isBinary, address),
      );
    });

    ws.on("close", () => {
      removeClient(bucket, entry);
      cleanupRoute(routeId);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  if (budget.damaged) log({ event: "usage_file_damaged" });
  if (budget.isSpent()) logTransferLimit();

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  return {
    host,
    port: actualPort,
    close: async () => {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
      }
      clearInterval(sweepTimer);
      clearInterval(saveTimer);
      clearInterval(summaryTimer);
      logSummary();
      // Saved first as well, in case the server is stopped before every connection has closed.
      saveUsage();
      const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
      // Plain HTTP connections would hold the server open; upgraded sockets are not affected.
      server.closeAllConnections();
      // Peers that hear the relay is restarting reconnect with their usual backoff.
      for (const client of wss.clients) {
        forget(client);
        client.resume();
        closeWithGraceTerminate(client, 1012, "relay_restarting");
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await serverClosed;
      saveUsage();
    },
  };
}
