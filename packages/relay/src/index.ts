import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  isPreimageRouteId,
  parseAndVerifyRelayPreimageAuth,
} from "./route-auth.js";

export * from "./e2ee.js";
export * from "./route-auth.js";

export interface RelayOptions {
  host?: string;
  port?: number;
  maxClientsPerRoute?: number;
  maxPayloadBytes?: number;
  maxBufferedBytes?: number;
  maxTotalConnections?: number;
  maxRoutes?: number;
  heartbeatIntervalMs?: number;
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
  /** Multiplexed 1:1 client entries keyed by connectionId. */
  multiplexedClients: Map<string, MultiplexedClient>;
}

const CONNECTION_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;
const MAX_CONTROL_MESSAGE_BYTES = 4096;
const REJECT_TERMINATE_GRACE_MS = 1000;
/** On a slow link a pong waits behind data sent before the ping, so one late pong is not a dead peer. */
const MAX_UNANSWERED_PINGS = 3;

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
  const maxTotalConnections = options.maxTotalConnections ?? 256;
  const maxRoutes = options.maxRoutes ?? 128;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25_000;

  const routes = new Map<string, RouteBucket>();
  const unansweredPings = new WeakMap<WebSocket, number>();
  const admittedSockets = new Set<WebSocket>();

  const sendJsonSafe = (ws: WebSocket | undefined, payload: Record<string, unknown>): void => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const serialized = JSON.stringify(payload);
    const bytes = Buffer.byteLength(serialized);
    if (ws.bufferedAmount + bytes > maxBufferedBytes) {
      ws.terminate();
      return;
    }
    try {
      ws.send(serialized);
    } catch {
      ws.terminate();
    }
  };

  const getOrCreateRoute = (routeId: string): RouteBucket | null => {
    let bucket = routes.get(routeId);
    if (!bucket) {
      if (routes.size >= maxRoutes) {
        return null;
      }
      bucket = { multiplexedClients: new Map() };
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

  const forwardWithBackpressure = (
    targetWs: WebSocket | undefined,
    sourceWs: WebSocket,
    data: Parameters<WebSocket["send"]>[0],
    isBinary: boolean,
  ) => {
    if (!targetWs || targetWs.readyState !== WebSocket.OPEN) return;
    const incomingBytes = rawDataByteLength(data);
    if (targetWs.bufferedAmount + incomingBytes > maxBufferedBytes) {
      // Immediately terminate stalled target to reclaim send buffer memory, and notify source
      targetWs.terminate();
      if (sourceWs.readyState === WebSocket.OPEN) {
        closeWithGraceTerminate(sourceWs, 1013, "backpressure_limit_exceeded");
      }
      return;
    }
    try {
      targetWs.send(data, { binary: isBinary });
    } catch {
      targetWs.terminate();
    }
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "gomsoon-relay",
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
  });

  const heartbeatTimer =
    heartbeatIntervalMs > 0
      ? setInterval(() => {
          for (const ws of wss.clients) {
            if (ws.readyState !== WebSocket.OPEN) continue;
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

  wss.on("connection", (ws, req) => {
    // Prevent uncaught error events (e.g. oversized frame RangeError) from crashing the relay process
    ws.on("error", () => {
      // ws automatically closes offending sockets; ignore process-level unhandled error
    });

    if (admittedSockets.size >= maxTotalConnections) {
      closeWithGraceTerminate(ws, 1013, "relay_capacity_exceeded");
      return;
    }

    const parsedUrl = new URL(req.url ?? "/relay", "http://localhost");
    const routeId = parsedUrl.searchParams.get("route") ?? "";
    const role = parsedUrl.searchParams.get("role") ?? "";
    const channel = parsedUrl.searchParams.get("channel") ?? "";
    const connectionIdParam = parsedUrl.searchParams.get("connectionId") ?? "";

    if (!isPreimageRouteId(routeId) || (role !== "daemon" && role !== "client")) {
      closeWithGraceTerminate(ws, 1008, "invalid_route_or_role");
      return;
    }

    const admit = () => {
      admittedSockets.add(ws);
      unansweredPings.set(ws, 0);
      // Only protocol-level pong proves TCP read/write liveness (never reset in on("message"))
      ws.on("pong", () => {
        unansweredPings.set(ws, 0);
      });
      ws.once("close", () => {
        admittedSockets.delete(ws);
      });
    };

    if (role === "daemon") {
      const authHeader = req.headers.authorization;
      const authResult = parseAndVerifyRelayPreimageAuth(routeId, authHeader);
      if (!authResult.ok) {
        closeWithGraceTerminate(ws, 1008, authResult.reason);
        return;
      }

      // 1) Multiplexed daemon control channel
      if (channel === "control") {
        const bucket = getOrCreateRoute(routeId);
        if (!bucket) {
          closeWithGraceTerminate(ws, 1013, "relay_route_limit_exceeded");
          return;
        }
        admit();
        if (bucket.controlDaemon && bucket.controlDaemon.readyState === WebSocket.OPEN) {
          closeWithGraceTerminate(bucket.controlDaemon, 1012, "replaced_by_new_daemon");
        }
        bucket.controlDaemon = ws;

        // Send active client connectionIds so daemon opens 1:1 data sockets
        sendJsonSafe(ws, {
          type: "sync",
          connectionIds: Array.from(bucket.multiplexedClients.keys()),
        });

        ws.on("message", (data) => {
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
          closeWithGraceTerminate(ws, 1008, "invalid_connection_id");
          return;
        }
        const bucket = routes.get(routeId);
        const entry = bucket?.multiplexedClients.get(connectionIdParam);
        if (!bucket || !entry || entry.clientWs.readyState !== WebSocket.OPEN) {
          closeWithGraceTerminate(ws, 1001, "client_not_connected");
          cleanupRoute(routeId);
          return;
        }
        admit();
        if (entry.daemonDataWs && entry.daemonDataWs.readyState === WebSocket.OPEN) {
          closeWithGraceTerminate(entry.daemonDataWs, 1012, "replaced_by_new_data_socket");
        }
        entry.daemonDataWs = ws;

        ws.on("message", (data, isBinary) => {
          forwardWithBackpressure(entry.clientWs, ws, data, isBinary);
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

      closeWithGraceTerminate(ws, 1008, "control_channel_required");
      return;
    }

    // role === "client": require an active authenticated daemon on this route so
    // unauthenticated clients can never allocate or exhaust global route buckets
    const bucket = routes.get(routeId);
    if (!bucket || !bucket.controlDaemon || bucket.controlDaemon.readyState !== WebSocket.OPEN) {
      closeWithGraceTerminate(ws, 1001, "daemon_offline");
      return;
    }
    if (bucket.multiplexedClients.size >= maxClientsPerRoute) {
      closeWithGraceTerminate(ws, 1013, "route_client_limit_reached");
      return;
    }

    admit();
    const connectionId = createConnectionId();
    const entry: MultiplexedClient = { connectionId, clientWs: ws };
    bucket.multiplexedClients.set(connectionId, entry);

    sendJsonSafe(bucket.controlDaemon, { type: "connected", connectionId });

    ws.on("message", (data, isBinary) => {
      forwardWithBackpressure(entry.daemonDataWs, ws, data, isBinary);
    });

    ws.on("close", () => {
      const removed = bucket.multiplexedClients.delete(connectionId);
      if (entry.daemonDataWs && entry.daemonDataWs.readyState === WebSocket.OPEN) {
        closeWithGraceTerminate(entry.daemonDataWs, 1001, "client_disconnected");
      }
      if (removed) {
        sendJsonSafe(bucket.controlDaemon, { type: "disconnected", connectionId });
      }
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

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  return {
    host,
    port: actualPort,
    close: async () => {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
      }
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const host = process.env["GOMSOON_RELAY_HOST"] ?? "127.0.0.1";
  const port = Number(process.env["GOMSOON_RELAY_PORT"] ?? "8787");
  void startRelay({ host, port }).then((relay) => {
    // eslint-disable-next-line no-console
    console.log(`gomsoon-relay listening on ws://${relay.host}:${relay.port}/relay`);
  });
}
