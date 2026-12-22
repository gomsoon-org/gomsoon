import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AgentProfileSchema,
  DaemonConfigSchema,
  PROTOCOL_VERSION,
  ProviderIdSchema,
  SidebarStateSchema,
  type AgentProfile,
  type DaemonConfig,
  type ProviderCatalogSnapshot,
  type ProviderId,
  type SidebarState,
} from "@gomsoon/protocol";
import { WebSocketServer } from "ws";
import {
  ProviderRegistry,
  type BuildProviderLaunchOptions,
  type DiscoverProviderOptions,
  type ProviderAdapter,
  type ProviderLaunchSpec,
} from "./providers/index.js";

export * from "./providers/index.js";

const MAX_JSON_BODY_BYTES = 1024 * 1024;

export interface DaemonOptions {
  homeDir?: string;
  config?: Partial<DaemonConfig>;
  providerAdapters?: Partial<Record<ProviderId, ProviderAdapter>>;
  baseEnv?: NodeJS.ProcessEnv;
}

export interface RunningDaemon {
  host: string;
  port: number;
  homeDir: string;
  getConfig(): DaemonConfig;
  getSidebarState(): SidebarState;
  updateSidebarState(next: Partial<SidebarState>): Promise<SidebarState>;
  listProviders(options?: DiscoverProviderOptions): Promise<ProviderCatalogSnapshot[]>;
  getProviderCatalog(
    provider: ProviderId,
    options?: DiscoverProviderOptions,
  ): Promise<ProviderCatalogSnapshot>;
  listAgentProfiles(): AgentProfile[];
  upsertAgentProfile(profile: AgentProfile): Promise<AgentProfile>;
  deleteAgentProfile(id: string): Promise<boolean>;
  buildProviderLaunch(
    provider: ProviderId,
    options?: Omit<BuildProviderLaunchOptions, "config">,
  ): ProviderLaunchSpec;
  resolveProfileLaunch(
    profileId: string,
    overrides?: Omit<BuildProviderLaunchOptions, "config" | "profile">,
  ): ProviderLaunchSpec;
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

async function readConfigObjectStrict(filePath: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw err;
  }

  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

async function writeJsonAtomic(
  filePath: string,
  data: unknown,
  defaultMode?: number,
): Promise<void> {
  let targetMode = defaultMode;
  try {
    const existing = await stat(filePath);
    targetMode = existing.mode & 0o777;
  } catch {
    // File does not exist yet; use defaultMode if supplied.
  }

  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(
    tempPath,
    `${JSON.stringify(data, null, 2)}\n`,
    targetMode !== undefined ? { encoding: "utf8", mode: targetMode } : "utf8",
  );
  if (targetMode !== undefined) {
    await chmod(tempPath, targetMode);
  }
  await rename(tempPath, filePath);
}

class HttpRequestError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpRequestError";
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new HttpRequestError(413, "Request body too large");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    throw new HttpRequestError(400, "Empty JSON request body");
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpRequestError(400, "Invalid JSON request body");
  }
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function parseRefreshParam(url: URL): boolean {
  const raw = url.searchParams.get("refresh");
  return raw === "1" || raw === "true";
}

function safeDecodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpRequestError(400, "Invalid URL path encoding");
  }
}

export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  const homeDir = resolveGomsoonHome(options.homeDir);
  await mkdir(homeDir, { recursive: true });

  const configPath = join(homeDir, "config.json");
  const sidebarPath = join(homeDir, "sidebar-state.json");

  const { agentProfiles: _initialProfiles, ...runtimeConfigOverrides } =
    options.config ?? {};
  const initialStoredConfig = await readConfigObjectStrict(configPath);
  let config = DaemonConfigSchema.parse({
    ...initialStoredConfig,
    ...options.config,
  });

  let sidebarState = SidebarStateSchema.parse(
    await readJsonOrDefault<Record<string, unknown>>(sidebarPath, {}),
  );

  let configWriteQueue: Promise<void> = Promise.resolve();
  const enqueueConfigWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const next = configWriteQueue.then(work, work);
    configWriteQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const providerRegistry = new ProviderRegistry(() => config, {
    adapters: options.providerAdapters,
    baseEnv: options.baseEnv,
  });

  const upsertAgentProfile = (profileInput: AgentProfile): Promise<AgentProfile> =>
    enqueueConfigWrite(async () => {
      const profile = AgentProfileSchema.parse(profileInput);
      const currentDiskConfig = await readConfigObjectStrict(configPath);
      const baseProfiles =
        currentDiskConfig["agentProfiles"] !== undefined
          ? DaemonConfigSchema.parse(currentDiskConfig).agentProfiles
          : config.agentProfiles;

      const nextProfiles = [...baseProfiles];
      const existingIndex = nextProfiles.findIndex((entry) => entry.id === profile.id);
      if (existingIndex === -1) {
        nextProfiles.push(profile);
      } else {
        nextProfiles[existingIndex] = profile;
      }

      const nextDiskConfig = {
        ...currentDiskConfig,
        agentProfiles: nextProfiles,
      };
      await writeJsonAtomic(configPath, nextDiskConfig, 0o600);
      config = DaemonConfigSchema.parse({
        ...nextDiskConfig,
        ...runtimeConfigOverrides,
        agentProfiles: nextProfiles,
      });
      return profile;
    });

  const deleteAgentProfile = (id: string): Promise<boolean> =>
    enqueueConfigWrite(async () => {
      const currentDiskConfig = await readConfigObjectStrict(configPath);
      const baseProfiles =
        currentDiskConfig["agentProfiles"] !== undefined
          ? DaemonConfigSchema.parse(currentDiskConfig).agentProfiles
          : config.agentProfiles;

      const nextProfiles = baseProfiles.filter((entry) => entry.id !== id);
      if (nextProfiles.length === baseProfiles.length) {
        return false;
      }

      const nextDiskConfig = {
        ...currentDiskConfig,
        agentProfiles: nextProfiles,
      };
      await writeJsonAtomic(configPath, nextDiskConfig, 0o600);
      config = DaemonConfigSchema.parse({
        ...nextDiskConfig,
        ...runtimeConfigOverrides,
        agentProfiles: nextProfiles,
      });
      return true;
    });

  const handleHttpRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = url.pathname;

    if (method === "GET" && pathname === "/healthz") {
      sendJson(res, 200, {
        ok: true,
        service: "gomsoon-daemon",
        protocolVersion: PROTOCOL_VERSION,
      });
      return;
    }

    if (method === "GET" && pathname === "/api/sidebar") {
      sendJson(res, 200, sidebarState);
      return;
    }

    if (method === "GET" && pathname === "/api/providers") {
      const providers = await providerRegistry.discoverAll({
        refresh: parseRefreshParam(url),
      });
      sendJson(res, 200, { providers });
      return;
    }

    if (method === "POST" && pathname === "/api/providers/refresh") {
      const providers = await providerRegistry.discoverAll({ refresh: true });
      sendJson(res, 200, { providers });
      return;
    }

    const providerModelsMatch = /^\/api\/providers\/([^/]+)\/models$/.exec(pathname);
    if (method === "GET" && providerModelsMatch) {
      const decodedProvider = safeDecodePathParam(providerModelsMatch[1]!);
      const parsedId = ProviderIdSchema.safeParse(decodedProvider);
      if (!parsedId.success) {
        sendJson(res, 404, { error: "provider_not_found" });
        return;
      }
      const snapshot = await providerRegistry.discoverProvider(parsedId.data, {
        refresh: parseRefreshParam(url),
      });
      sendJson(res, 200, snapshot);
      return;
    }

    if (method === "GET" && pathname === "/api/profiles") {
      sendJson(res, 200, { profiles: providerRegistry.listProfiles() });
      return;
    }

    const profileMatch = /^\/api\/profiles\/([^/]+)$/.exec(pathname);
    if (profileMatch) {
      const profileId = safeDecodePathParam(profileMatch[1]!);

      if (method === "PUT") {
        const body = await readJsonBody(req);
        const parsed = AgentProfileSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, {
            error: "invalid_profile",
            message: parsed.error.issues[0]?.message ?? "Invalid agent profile",
          });
          return;
        }
        if (parsed.data.id !== profileId) {
          sendJson(res, 400, {
            error: "profile_id_mismatch",
            message: "Profile id in body must match URL path",
          });
          return;
        }
        const profile = await upsertAgentProfile(parsed.data);
        sendJson(res, 200, { profile });
        return;
      }

      if (method === "DELETE") {
        const deleted = await deleteAgentProfile(profileId);
        if (!deleted) {
          sendJson(res, 404, { error: "profile_not_found" });
          return;
        }
        sendJson(res, 200, { deleted: true });
        return;
      }
    }

    sendJson(res, 404, { error: "not_found" });
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleHttpRequest(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpRequestError) {
        sendJson(res, err.statusCode, { error: "bad_request", message: err.message });
        return;
      }
      sendJson(res, 500, { error: "internal_error" });
    });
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
    getConfig: () => config,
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
    listProviders: (discoverOptions) => providerRegistry.discoverAll(discoverOptions),
    getProviderCatalog: (provider, discoverOptions) =>
      providerRegistry.discoverProvider(provider, discoverOptions),
    listAgentProfiles: () => providerRegistry.listProfiles(),
    upsertAgentProfile,
    deleteAgentProfile,
    buildProviderLaunch: (provider, launchOptions) =>
      providerRegistry.buildLaunchSpec(provider, launchOptions),
    resolveProfileLaunch: (profileId, overrides) =>
      providerRegistry.resolveProfileLaunch(profileId, overrides),
    async close() {
      await providerRegistry.dispose();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}
