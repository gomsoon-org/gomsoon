import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DaemonConfigSchema,
  PROTOCOL_VERSION,
  SidebarStateSchema,
  type DaemonConfig,
  type SidebarState,
} from "@gomsoon/protocol";
import { WebSocketServer } from "ws";

export interface DaemonOptions {
  homeDir?: string;
  config?: Partial<DaemonConfig>;
}

export interface RunningDaemon {
  host: string;
  port: number;
  homeDir: string;
  getSidebarState(): SidebarState;
  updateSidebarState(next: Partial<SidebarState>): Promise<SidebarState>;
  close(): Promise<void>;
}

export function resolveGomsoonHome(customHome?: string): string {
  return customHome ?? process.env["GOMSOON_HOME"] ?? join(homedir(), ".gomsoon");
}

async function readJsonOrDefault<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tempPath, filePath);
}

export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  const homeDir = resolveGomsoonHome(options.homeDir);
  await mkdir(homeDir, { recursive: true });

  const configPath = join(homeDir, "config.json");
  const sidebarPath = join(homeDir, "sidebar-state.json");

  const storedConfig = await readJsonOrDefault<Record<string, unknown>>(configPath, {});
  const config = DaemonConfigSchema.parse({
    ...storedConfig,
    ...options.config,
  });

  let sidebarState = SidebarStateSchema.parse(
    await readJsonOrDefault<Record<string, unknown>>(sidebarPath, {}),
  );

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "gomsoon-daemon",
          protocolVersion: PROTOCOL_VERSION,
        }),
      );
      return;
    }

    if (req.method === "GET" && req.url === "/api/sidebar") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(sidebarState));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (socket) => {
    socket.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        sidebarState,
      }),
    );
  });

  const broadcastSidebarState = () => {
    const payload = JSON.stringify({
      type: "sidebar_state_updated",
      sidebarState,
    });
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) {
        client.send(payload);
      }
    }
  };

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : config.port;

  return {
    host: config.host,
    port: actualPort,
    homeDir,
    getSidebarState: () => sidebarState,
    async updateSidebarState(next: Partial<SidebarState>) {
      sidebarState = SidebarStateSchema.parse({
        ...sidebarState,
        ...next,
        version: sidebarState.version + 1,
        updatedAt: new Date().toISOString(),
      });
      await writeJsonAtomic(sidebarPath, sidebarState);
      broadcastSidebarState();
      return sidebarState;
    },
    async close() {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}
