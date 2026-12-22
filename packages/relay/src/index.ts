import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";

export interface RelayOptions {
  host?: string;
  port?: number;
  maxClientsPerRoute?: number;
  maxPayloadBytes?: number;
}

export interface RunningRelay {
  host: string;
  port: number;
  close(): Promise<void>;
}

interface RouteBucket {
  daemon?: WebSocket;
  clients: Set<WebSocket>;
}

const ROUTE_ID_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;

export async function startRelay(options: RelayOptions = {}): Promise<RunningRelay> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8787;
  const maxClientsPerRoute = options.maxClientsPerRoute ?? 8;
  const maxPayloadBytes = options.maxPayloadBytes ?? 1024 * 1024;

  const routes = new Map<string, RouteBucket>();

  const getOrCreateRoute = (routeId: string): RouteBucket => {
    let bucket = routes.get(routeId);
    if (!bucket) {
      bucket = { clients: new Set() };
      routes.set(routeId, bucket);
    }
    return bucket;
  };

  const cleanupRoute = (routeId: string) => {
    const bucket = routes.get(routeId);
    if (bucket && !bucket.daemon && bucket.clients.size === 0) {
      routes.delete(routeId);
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

  wss.on("connection", (ws, req) => {
    const parsedUrl = new URL(req.url ?? "/relay", "http://localhost");
    const routeId = parsedUrl.searchParams.get("route") ?? "";
    const role = parsedUrl.searchParams.get("role") ?? "";

    if (!ROUTE_ID_PATTERN.test(routeId) || (role !== "daemon" && role !== "client")) {
      ws.close(1008, "invalid_route_or_role");
      return;
    }

    const bucket = getOrCreateRoute(routeId);

    if (role === "daemon") {
      if (bucket.daemon && bucket.daemon.readyState === WebSocket.OPEN) {
        bucket.daemon.close(1012, "replaced_by_new_daemon");
      }
      bucket.daemon = ws;

      ws.on("message", (data, isBinary) => {
        for (const client of bucket.clients) {
          if (client.readyState === WebSocket.OPEN) {
            client.send(data, { binary: isBinary });
          }
        }
      });

      ws.on("close", () => {
        if (bucket.daemon === ws) {
          bucket.daemon = undefined;
        }
        cleanupRoute(routeId);
      });
      return;
    }

    if (bucket.clients.size >= maxClientsPerRoute) {
      ws.close(1013, "route_client_limit_reached");
      return;
    }

    bucket.clients.add(ws);

    ws.on("message", (data, isBinary) => {
      if (bucket.daemon && bucket.daemon.readyState === WebSocket.OPEN) {
        bucket.daemon.send(data, { binary: isBinary });
      }
    });

    ws.on("close", () => {
      bucket.clients.delete(ws);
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

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;

  return {
    host,
    port: actualPort,
    async close() {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}
