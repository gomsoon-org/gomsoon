import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AgentProfileSchema,
  DaemonClientMessageSchema,
  DaemonConfigPatchSchema,
  DaemonConfigSchema,
  ImportAllActiveSessionsRequestSchema,
  ImportSessionRequestSchema,
  NativeSessionProviderSchema,
  PROVIDER_IDS,
  PROTOCOL_VERSION,
  ProjectSummarySchema,
  ProviderConfigSchema,
  ProviderIdSchema,
  RedactedDaemonConfigSchema,
  RevealEnvRequestSchema,
  SidebarCatalogSchema,
  SidebarStatePatchSchema,
  SidebarStateSchema,
  WorkspaceSummarySchema,
  isSensitiveEnvEntry,
  mergeSidebarStatePatch,
  type AgentProfile,
  type DaemonConfig,
  type DaemonConfigPatch,
  type ImportAllActiveSessionsRequest,
  type ImportAllActiveSessionsResponse,
  type ImportSessionRequest,
  type ImportedSessionRecord,
  type NativeSessionProvider,
  type NativeSessionsListResponse,
  type ProjectSummary,
  type ProviderCatalogSnapshot,
  type ProviderId,
  type RedactedDaemonConfig,
  type RedactedProviderConfig,
  type SessionTranscript,
  type SidebarCatalog,
  type SidebarState,
  type SidebarStatePatch,
  type WorkspaceRecord,
  type WorkspaceSummary,
} from "@gomsoon/protocol";
import { WebSocketServer, type WebSocket } from "ws";
import {
  ProviderRegistry,
  type BuildProviderLaunchOptions,
  type DiscoverProviderOptions,
  type ProviderAdapter,
  type ProviderLaunchSpec,
} from "./providers/index.js";
import {
  ProviderScanError,
  SessionAlreadyImportedError,
  SessionImportService,
  SessionNotFoundError,
  WorkspaceMismatchError,
  type ListNativeSessionsOptions,
  type ScannerRoots,
  type SingleImportResult,
} from "./sessions/index.js";

export * from "./providers/index.js";
export * from "./sessions/index.js";

const MAX_JSON_BODY_BYTES = 1024 * 1024;
const MAX_WS_PAYLOAD_BYTES = 256 * 1024;
const ALLOWED_LOCAL_ORIGIN_RE =
  /^(?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?|capacitor:\/\/localhost)$/i;

export interface DaemonOptions {
  homeDir?: string;
  config?: Partial<DaemonConfig>;
  providerAdapters?: Partial<Record<ProviderId, ProviderAdapter>>;
  baseEnv?: NodeJS.ProcessEnv;
  scannerRoots?: ScannerRoots;
}

export interface RunningDaemon {
  host: string;
  port: number;
  homeDir: string;
  getConfig(): DaemonConfig;
  getRedactedConfig(): RedactedDaemonConfig;
  updateConfig(patch: DaemonConfigPatch): Promise<RedactedDaemonConfig>;
  revealProviderEnv(provider: ProviderId, key: string): string | null;
  getSidebarState(): SidebarState;
  updateSidebarState(next: SidebarStatePatch): Promise<SidebarState>;
  getCatalog(): SidebarCatalog;
  setCatalog(next: SidebarCatalog): Promise<SidebarCatalog>;
  upsertProject(project: ProjectSummary): Promise<SidebarCatalog>;
  upsertWorkspace(workspace: WorkspaceSummary): Promise<SidebarCatalog>;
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
  listNativeSessions(options?: ListNativeSessionsOptions): Promise<NativeSessionsListResponse>;
  importAllActiveSessions(
    request?: ImportAllActiveSessionsRequest,
  ): Promise<ImportAllActiveSessionsResponse>;
  importNativeSession(request: ImportSessionRequest): Promise<SingleImportResult>;
  listWorkspaces(): WorkspaceRecord[];
  listImportedSessions(options?: { includeArchived?: boolean }): ImportedSessionRecord[];
  getSessionTranscript(sessionId: string): Promise<SessionTranscript | null>;
  archiveSession(sessionId: string): Promise<ImportedSessionRecord | null>;
  unarchiveSession(sessionId: string): Promise<ImportedSessionRecord | null>;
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
  options: { enforceMode?: boolean } = {},
): Promise<void> {
  let targetMode = defaultMode;
  if (!options.enforceMode) {
    try {
      const existing = await stat(filePath);
      targetMode = existing.mode & 0o777;
    } catch {
      // File does not exist yet; use defaultMode if supplied.
    }
  }

  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      tempPath,
      `${JSON.stringify(data, null, 2)}\n`,
      targetMode !== undefined ? { encoding: "utf8", mode: targetMode } : "utf8",
    );
    if (targetMode !== undefined) {
      await chmod(tempPath, targetMode);
    }
    await rename(tempPath, filePath);
  } catch (err) {
    await unlink(tempPath).catch(() => {});
    throw err;
  }
}

const LOOPBACK_HOST_HEADER_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function isHostAndOriginLocal(req: IncomingMessage): boolean {
  const hostHeader = req.headers.host;
  if (typeof hostHeader !== "string" || !LOOPBACK_HOST_HEADER_RE.test(hostHeader.trim())) {
    return false;
  }
  const originHeader = req.headers.origin;
  if (
    typeof originHeader === "string" &&
    originHeader.trim().length > 0 &&
    !ALLOWED_LOCAL_ORIGIN_RE.test(originHeader.trim())
  ) {
    return false;
  }
  return true;
}

function isLocalLoopbackAuthorized(req: IncomingMessage): boolean {
  return isLoopbackAddress(req.socket.remoteAddress) && isHostAndOriginLocal(req);
}

class HttpRequestError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly code = "bad_request",
  ) {
    super(message);
    this.name = "HttpRequestError";
  }
}

async function readJsonBody(
  req: IncomingMessage,
  options: { allowEmpty?: boolean } = {},
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new HttpRequestError(413, "Request body too large", "payload_too_large");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    if (options.allowEmpty) return {};
    throw new HttpRequestError(400, "Empty JSON request body", "empty_body");
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpRequestError(400, "Invalid JSON request body", "invalid_json");
  }
}

function parseProvidersParam(raw: string | null): NativeSessionProvider[] | undefined {
  if (!raw) return undefined;
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const parsed: NativeSessionProvider[] = [];
  for (const part of parts) {
    const result = NativeSessionProviderSchema.safeParse(part);
    if (!result.success) {
      throw new HttpRequestError(400, `Unsupported native session provider: ${part}`);
    }
    parsed.push(result.data);
  }
  return parsed;
}

function corsHeadersFor(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type",
    vary: "origin",
  };
  const origin = req.headers.origin;
  if (typeof origin === "string" && (origin === "null" || ALLOWED_LOCAL_ORIGIN_RE.test(origin))) {
    headers["access-control-allow-origin"] = origin;
  }
  return headers;
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  res.writeHead(statusCode, {
    "content-type": "application/json",
    ...corsHeadersFor(req),
  });
  res.end(JSON.stringify(payload));
}

function sendNoContent(req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(204, corsHeadersFor(req));
  res.end();
}

function safeSend(socket: WebSocket, message: unknown): void {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

function upsertById<T extends { id: string }>(items: readonly T[], nextItem: T): T[] {
  const idx = items.findIndex((item) => item.id === nextItem.id);
  return idx >= 0
    ? items.map((item, i) => (i === idx ? nextItem : item))
    : [...items, nextItem];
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
  const catalogPath = join(homeDir, "catalog.json");

  const { agentProfiles: _initialProfiles, ...initialRuntimeOverrides } =
    options.config ?? {};
  const runtimeConfigOverrides: Partial<DaemonConfig> = { ...initialRuntimeOverrides };
  const initialStoredConfig = await readConfigObjectStrict(configPath);
  let config = DaemonConfigSchema.parse({
    ...initialStoredConfig,
    ...options.config,
  });

  const buildRedactedConfig = (source: DaemonConfig): RedactedDaemonConfig => {
    const providers: Partial<Record<ProviderId, RedactedProviderConfig>> = {};
    for (const providerId of PROVIDER_IDS) {
      const providerCfg = source.providers?.[providerId];
      const legacyEnv = source.providerEnv?.[providerId] ?? {};
      const mergedEnv: Record<string, string> = {
        ...legacyEnv,
        ...(providerCfg?.env ?? {}),
      };
      const envEntries = Object.entries(mergedEnv)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => {
          const sensitive = isSensitiveEnvEntry(key, value);
          return {
            key,
            value: sensitive ? null : value,
            sensitive,
            masked: sensitive,
          };
        });
      providers[providerId] = {
        command: providerCfg?.command,
        env: envEntries,
        unsetEnv: providerCfg?.unsetEnv ?? [],
        enabled: providerCfg?.enabled ?? true,
        models: providerCfg?.models,
        additionalModels: providerCfg?.additionalModels ?? [],
      };
    }
    return RedactedDaemonConfigSchema.parse({
      port: source.port,
      host: source.host,
      appendSystemPrompt: source.appendSystemPrompt,
      relayUrl: source.relayUrl,
      providers,
      agentProfiles: source.agentProfiles,
      catalogRefreshTimeoutMs: source.catalogRefreshTimeoutMs,
    });
  };

  const revealProviderEnv = (provider: ProviderId, key: string): string | null => {
    const providerEnv = config.providers?.[provider]?.env;
    if (providerEnv && Object.prototype.hasOwnProperty.call(providerEnv, key)) {
      return providerEnv[key] ?? null;
    }
    const legacyEnv = config.providerEnv?.[provider];
    if (legacyEnv && Object.prototype.hasOwnProperty.call(legacyEnv, key)) {
      return legacyEnv[key] ?? null;
    }
    return null;
  };

  let sidebarState = SidebarStateSchema.parse(
    await readJsonOrDefault<Record<string, unknown>>(sidebarPath, {}),
  );
  let catalog = SidebarCatalogSchema.parse(
    await readJsonOrDefault<Record<string, unknown>>(catalogPath, {}),
  );

  // Serialize sidebar/catalog mutations so concurrent updates never collide on disk
  // or silently clobber sibling fields.
  let mutationQueue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = mutationQueue.then(task, task);
    mutationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  let configWriteQueue: Promise<void> = Promise.resolve();
  const enqueueConfigWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const next = configWriteQueue.then(work, work);
    configWriteQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  let wss: WebSocketServer | undefined;

  const broadcast = (message: unknown) => {
    if (!wss) return;
    const payload = JSON.stringify(message);
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) {
        client.send(payload);
      }
    }
  };

  const providerRegistry = new ProviderRegistry(() => config, {
    adapters: options.providerAdapters,
    baseEnv: options.baseEnv,
  });

  const sessionImportService = await SessionImportService.create({
    homeDir,
    scannerRoots: options.scannerRoots,
    onStateChanged: (snapshot) => {
      broadcast({
        type: "sessions_updated",
        workspaces: snapshot.workspaces,
        importedSessions: snapshot.importedSessions,
      });
    },
  });

  const updateSidebarState = (nextPatch: SidebarStatePatch): Promise<SidebarState> => {
    const parsedPatch = SidebarStatePatchSchema.parse(nextPatch);
    return enqueue(async () => {
      const nextState = SidebarStateSchema.parse(
        mergeSidebarStatePatch(sidebarState, parsedPatch),
      );
      await writeJsonAtomic(sidebarPath, nextState);
      sidebarState = nextState;
      broadcast({
        type: "sidebar_state_updated",
        sidebarState,
      });
      return sidebarState;
    });
  };

  const commitCatalog = (nextCatalog: SidebarCatalog): Promise<SidebarCatalog> => {
    const parsedCatalog = SidebarCatalogSchema.parse(nextCatalog);
    return enqueue(async () => {
      await writeJsonAtomic(catalogPath, parsedCatalog);
      catalog = parsedCatalog;
      broadcast({
        type: "catalog_updated",
        catalog,
      });
      return catalog;
    });
  };

  const upsertProject = (project: ProjectSummary): Promise<SidebarCatalog> => {
    const parsed = ProjectSummarySchema.parse(project);
    return enqueue(async () => {
      const nextCatalog = SidebarCatalogSchema.parse({
        ...catalog,
        projects: upsertById(catalog.projects, parsed),
      });
      await writeJsonAtomic(catalogPath, nextCatalog);
      catalog = nextCatalog;
      broadcast({
        type: "catalog_updated",
        catalog,
      });
      return catalog;
    });
  };

  const upsertWorkspace = (workspace: WorkspaceSummary): Promise<SidebarCatalog> => {
    const parsed = WorkspaceSummarySchema.parse(workspace);
    return enqueue(async () => {
      const nextCatalog = SidebarCatalogSchema.parse({
        ...catalog,
        workspaces: upsertById(catalog.workspaces, parsed),
      });
      await writeJsonAtomic(catalogPath, nextCatalog);
      catalog = nextCatalog;
      broadcast({
        type: "catalog_updated",
        catalog,
      });
      return catalog;
    });
  };

  const updateConfig = (patchInput: DaemonConfigPatch): Promise<RedactedDaemonConfig> =>
    enqueueConfigWrite(async () => {
      const patch = DaemonConfigPatchSchema.parse(patchInput);
      const currentDiskConfig = await readConfigObjectStrict(configPath);
      const baseConfig = DaemonConfigSchema.parse({
        ...config,
        ...currentDiskConfig,
      });

      const nextDiskConfig: Record<string, unknown> = { ...currentDiskConfig };
      if (patch.host !== undefined) nextDiskConfig["host"] = patch.host;
      if (patch.port !== undefined) nextDiskConfig["port"] = patch.port;
      if (patch.appendSystemPrompt !== undefined) {
        nextDiskConfig["appendSystemPrompt"] = patch.appendSystemPrompt;
      }
      if (patch.catalogRefreshTimeoutMs !== undefined) {
        nextDiskConfig["catalogRefreshTimeoutMs"] = patch.catalogRefreshTimeoutMs;
      }
      if (patch.relayUrl === null) {
        delete nextDiskConfig["relayUrl"];
      } else if (patch.relayUrl !== undefined) {
        nextDiskConfig["relayUrl"] = patch.relayUrl;
      }

      const nextProviders: Record<string, unknown> = { ...baseConfig.providers };
      const nextLegacyEnv: Record<string, Record<string, string>> = { ...baseConfig.providerEnv };
      let providersChanged = false;

      if (patch.providers) {
        for (const providerId of PROVIDER_IDS) {
          const providerPatch = patch.providers[providerId];
          if (!providerPatch) continue;
          providersChanged = true;

          const existingProvider = ProviderConfigSchema.parse(
            baseConfig.providers?.[providerId] ?? {},
          );
          const mergedEnv: Record<string, string> = {
            ...(baseConfig.providerEnv?.[providerId] ?? {}),
            ...existingProvider.env,
          };
          const legacyProviderEnv: Record<string, string> = {
            ...(baseConfig.providerEnv?.[providerId] ?? {}),
          };

          if (providerPatch.env) {
            for (const [envKey, envVal] of Object.entries(providerPatch.env)) {
              if (envVal === null) {
                delete mergedEnv[envKey];
                delete legacyProviderEnv[envKey];
              } else {
                mergedEnv[envKey] = envVal;
                delete legacyProviderEnv[envKey];
              }
            }
          }

          const nextProviderConfig = ProviderConfigSchema.parse({
            ...existingProvider,
            enabled: providerPatch.enabled ?? existingProvider.enabled,
            command:
              providerPatch.command === null
                ? undefined
                : (providerPatch.command ?? existingProvider.command),
            env: mergedEnv,
            unsetEnv: providerPatch.unsetEnv ?? existingProvider.unsetEnv,
            additionalModels:
              providerPatch.additionalModels ?? existingProvider.additionalModels,
          });
          nextProviders[providerId] = nextProviderConfig;
          if (Object.keys(legacyProviderEnv).length > 0) {
            nextLegacyEnv[providerId] = legacyProviderEnv;
          } else {
            delete nextLegacyEnv[providerId];
          }
        }
        nextDiskConfig["providers"] = nextProviders;
        if (Object.keys(nextLegacyEnv).length > 0) {
          nextDiskConfig["providerEnv"] = nextLegacyEnv;
        } else {
          delete nextDiskConfig["providerEnv"];
        }
      }

      if (patch.host !== undefined) delete runtimeConfigOverrides.host;
      if (patch.port !== undefined) delete runtimeConfigOverrides.port;
      if (patch.appendSystemPrompt !== undefined) {
        delete runtimeConfigOverrides.appendSystemPrompt;
      }
      if (patch.relayUrl !== undefined) delete runtimeConfigOverrides.relayUrl;
      if (patch.catalogRefreshTimeoutMs !== undefined) {
        delete runtimeConfigOverrides.catalogRefreshTimeoutMs;
      }
      if (providersChanged) {
        delete runtimeConfigOverrides.providers;
        delete runtimeConfigOverrides.providerEnv;
      }

      const parsedNextConfig = DaemonConfigSchema.parse({
        ...baseConfig,
        ...nextDiskConfig,
        ...runtimeConfigOverrides,
        ...(patch.relayUrl === null ? { relayUrl: undefined } : {}),
      });

      await writeJsonAtomic(configPath, nextDiskConfig, 0o600, { enforceMode: true });
      config = parsedNextConfig;

      if (providersChanged || patch.catalogRefreshTimeoutMs !== undefined) {
        providerRegistry.invalidateCache();
      }

      const redacted = buildRedactedConfig(config);
      broadcast({ type: "config_updated", config: redacted });
      return redacted;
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
      await writeJsonAtomic(configPath, nextDiskConfig, 0o600, { enforceMode: true });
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
      await writeJsonAtomic(configPath, nextDiskConfig, 0o600, { enforceMode: true });
      config = DaemonConfigSchema.parse({
        ...nextDiskConfig,
        ...runtimeConfigOverrides,
        agentProfiles: nextProfiles,
      });
      return true;
    });

  const buildHelloPayload = () => ({
    type: "hello" as const,
    protocolVersion: PROTOCOL_VERSION,
    sidebarState,
    catalog,
    workspaces: sessionImportService.listWorkspaces(),
    importedSessions: sessionImportService.listImportedSessions({ includeArchived: true }),
  });

  const handleHttpRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = url.pathname;

    if (method === "OPTIONS") {
      sendNoContent(req, res);
      return;
    }

    if (pathname.startsWith("/api/") && !isHostAndOriginLocal(req)) {
      sendJson(req, res, 403, {
        error: "forbidden",
        message: "Rejected non-local Host or Origin header",
      });
      return;
    }

    if (method === "GET" && pathname === "/healthz") {
      sendJson(req, res, 200, {
        ok: true,
        service: "gomsoon-daemon",
        protocolVersion: PROTOCOL_VERSION,
      });
      return;
    }

    if (method === "GET" && pathname === "/api/sidebar") {
      sendJson(req, res, 200, sidebarState);
      return;
    }

    if ((method === "PATCH" || method === "PUT") && pathname === "/api/sidebar") {
      const rawBody = await readJsonBody(req);
      const parsed = SidebarStatePatchSchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(req, res, 400, {
          error: "invalid_sidebar_patch",
          details: parsed.error.issues,
        });
        return;
      }
      const updated = await updateSidebarState(parsed.data);
      sendJson(req, res, 200, updated);
      return;
    }

    if (method === "GET" && pathname === "/api/sidebar/catalog") {
      sendJson(req, res, 200, catalog);
      return;
    }

    if (method === "PUT" && pathname === "/api/sidebar/catalog") {
      const rawBody = await readJsonBody(req);
      const parsed = SidebarCatalogSchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(req, res, 400, {
          error: "invalid_catalog",
          details: parsed.error.issues,
        });
        return;
      }
      const updated = await commitCatalog(parsed.data);
      sendJson(req, res, 200, updated);
      return;
    }

    if (method === "POST" && pathname === "/api/projects") {
      const rawBody = await readJsonBody(req);
      const parsed = ProjectSummarySchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(req, res, 400, {
          error: "invalid_project",
          details: parsed.error.issues,
        });
        return;
      }
      const updated = await upsertProject(parsed.data);
      sendJson(req, res, 200, updated);
      return;
    }

    if (method === "POST" && pathname === "/api/sidebar/workspaces") {
      const rawBody = await readJsonBody(req);
      const parsed = WorkspaceSummarySchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(req, res, 400, {
          error: "invalid_workspace",
          details: parsed.error.issues,
        });
        return;
      }
      const updated = await upsertWorkspace(parsed.data);
      sendJson(req, res, 200, updated);
      return;
    }

    if (method === "GET" && pathname === "/api/config") {
      if (!isLocalLoopbackAuthorized(req)) {
        sendJson(req, res, 403, {
          error: "forbidden",
          message: "Reading daemon configuration is restricted to local loopback clients",
        });
        return;
      }
      sendJson(req, res, 200, { config: buildRedactedConfig(config) });
      return;
    }

    if (method === "PATCH" && pathname === "/api/config") {
      if (!isLocalLoopbackAuthorized(req)) {
        sendJson(req, res, 403, {
          error: "forbidden",
          message: "Modifying daemon configuration is restricted to local loopback clients",
        });
        return;
      }
      const body = await readJsonBody(req);
      const parsed = DaemonConfigPatchSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(req, res, 400, {
          error: "invalid_config_patch",
          message: parsed.error.issues[0]?.message ?? "Invalid daemon config patch",
        });
        return;
      }
      const updated = await updateConfig(parsed.data);
      sendJson(req, res, 200, { config: updated });
      return;
    }

    if (method === "POST" && pathname === "/api/config/reveal-env") {
      if (!isLocalLoopbackAuthorized(req)) {
        sendJson(req, res, 403, {
          error: "forbidden",
          message: "Revealing sensitive environment variables is restricted to local loopback clients",
        });
        return;
      }
      const body = await readJsonBody(req);
      const parsed = RevealEnvRequestSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(req, res, 400, {
          error: "invalid_reveal_request",
          message: parsed.error.issues[0]?.message ?? "Invalid reveal env request",
        });
        return;
      }
      const value = revealProviderEnv(parsed.data.provider, parsed.data.key);
      if (value === null) {
        sendJson(req, res, 404, { error: "env_key_not_found" });
        return;
      }
      sendJson(req, res, 200, {
        provider: parsed.data.provider,
        key: parsed.data.key,
        value,
      });
      return;
    }

    if (method === "GET" && pathname === "/api/providers") {
      const providers = await providerRegistry.discoverAll({
        refresh: parseRefreshParam(url),
      });
      sendJson(req, res, 200, { providers });
      return;
    }

    if (method === "POST" && pathname === "/api/providers/refresh") {
      const providers = await providerRegistry.discoverAll({ refresh: true });
      sendJson(req, res, 200, { providers });
      return;
    }

    const providerModelsMatch = /^\/api\/providers\/([^/]+)\/models$/.exec(pathname);
    if (method === "GET" && providerModelsMatch) {
      const decodedProvider = safeDecodePathParam(providerModelsMatch[1]!);
      const parsedId = ProviderIdSchema.safeParse(decodedProvider);
      if (!parsedId.success) {
        sendJson(req, res, 404, { error: "provider_not_found" });
        return;
      }
      const snapshot = await providerRegistry.discoverProvider(parsedId.data, {
        refresh: parseRefreshParam(url),
      });
      sendJson(req, res, 200, snapshot);
      return;
    }

    if (method === "GET" && pathname === "/api/workspaces") {
      sendJson(req, res, 200, { workspaces: sessionImportService.listWorkspaces() });
      return;
    }

    if (method === "GET" && pathname === "/api/sessions/native") {
      const providers = parseProvidersParam(url.searchParams.get("providers"));
      const cwd = url.searchParams.get("cwd") ?? undefined;
      const query = url.searchParams.get("q") ?? undefined;
      const limitRaw = url.searchParams.get("limit");
      let limit: number | undefined;
      if (limitRaw !== null && limitRaw.trim() !== "") {
        const parsedLimit = Number(limitRaw);
        if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
          throw new HttpRequestError(400, "Query parameter 'limit' must be a positive integer");
        }
        limit = parsedLimit;
      }
      const listing = await sessionImportService.listNativeSessions({
        providers,
        cwd,
        query,
        limit,
      });
      sendJson(req, res, 200, listing);
      return;
    }

    if (method === "POST" && pathname === "/api/sessions/import-all") {
      const body = await readJsonBody(req, { allowEmpty: true });
      const parsed = ImportAllActiveSessionsRequestSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(req, res, 400, {
          error: "invalid_import_request",
          message: parsed.error.issues[0]?.message ?? "Invalid bulk import request",
        });
        return;
      }
      const result = await sessionImportService.importAllActiveSessions(parsed.data);
      sendJson(req, res, 200, result);
      return;
    }

    if (method === "POST" && pathname === "/api/sessions/import") {
      const body = await readJsonBody(req);
      const parsed = ImportSessionRequestSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(req, res, 400, {
          error: "invalid_import_request",
          message: parsed.error.issues[0]?.message ?? "Invalid session import request",
        });
        return;
      }
      try {
        const result = await sessionImportService.importSingleSession(parsed.data);
        sendJson(req, res, 201, result);
      } catch (err) {
        if (err instanceof SessionAlreadyImportedError) {
          sendJson(req, res, 409, { error: "already_imported", message: err.message });
          return;
        }
        if (err instanceof SessionNotFoundError) {
          sendJson(req, res, 404, { error: "session_not_found", message: err.message });
          return;
        }
        if (err instanceof WorkspaceMismatchError) {
          sendJson(req, res, 400, { error: "workspace_mismatch", message: err.message });
          return;
        }
        if (err instanceof ProviderScanError) {
          sendJson(req, res, 502, { error: "provider_scan_failed", message: err.message });
          return;
        }
        throw err;
      }
      return;
    }

    if (method === "GET" && pathname === "/api/sessions/imported") {
      const includeArchived =
        url.searchParams.get("includeArchived") === "1" ||
        url.searchParams.get("includeArchived") === "true";
      sendJson(req, res, 200, {
        sessions: sessionImportService.listImportedSessions({ includeArchived }),
      });
      return;
    }

    const transcriptMatch = /^\/api\/sessions\/([^/]+)\/transcript$/.exec(pathname);
    if (method === "GET" && transcriptMatch) {
      const sessionId = safeDecodePathParam(transcriptMatch[1]!);
      const transcript = await sessionImportService.getTranscript(sessionId);
      if (!transcript) {
        sendJson(req, res, 404, { error: "transcript_not_found" });
        return;
      }
      sendJson(req, res, 200, transcript);
      return;
    }

    const archiveMatch = /^\/api\/sessions\/([^/]+)\/(archive|unarchive)$/.exec(pathname);
    if (method === "POST" && archiveMatch) {
      const sessionId = safeDecodePathParam(archiveMatch[1]!);
      const action = archiveMatch[2];
      const updated =
        action === "archive"
          ? await sessionImportService.archiveSession(sessionId)
          : await sessionImportService.unarchiveSession(sessionId);
      if (!updated) {
        sendJson(req, res, 404, { error: "session_not_found" });
        return;
      }
      sendJson(req, res, 200, { session: updated });
      return;
    }

    if (method === "GET" && pathname === "/api/profiles") {
      sendJson(req, res, 200, { profiles: providerRegistry.listProfiles() });
      return;
    }

    const profileMatch = /^\/api\/profiles\/([^/]+)$/.exec(pathname);
    if (profileMatch) {
      const profileId = safeDecodePathParam(profileMatch[1]!);

      if (method === "PUT") {
        const body = await readJsonBody(req);
        const parsed = AgentProfileSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(req, res, 400, {
            error: "invalid_profile",
            message: parsed.error.issues[0]?.message ?? "Invalid agent profile",
          });
          return;
        }
        if (parsed.data.id !== profileId) {
          sendJson(req, res, 400, {
            error: "profile_id_mismatch",
            message: "Profile id in body must match URL path",
          });
          return;
        }
        const profile = await upsertAgentProfile(parsed.data);
        sendJson(req, res, 200, { profile });
        return;
      }

      if (method === "DELETE") {
        const deleted = await deleteAgentProfile(profileId);
        if (!deleted) {
          sendJson(req, res, 404, { error: "profile_not_found" });
          return;
        }
        sendJson(req, res, 200, { deleted: true });
        return;
      }
    }

    sendJson(req, res, 404, { error: "not_found" });
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleHttpRequest(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpRequestError) {
        sendJson(req, res, err.statusCode, { error: err.code, message: err.message });
        return;
      }
      sendJson(req, res, 500, { error: "internal_error" });
    });
  });

  wss = new WebSocketServer({
    server,
    path: "/ws",
    maxPayload: MAX_WS_PAYLOAD_BYTES,
    verifyClient: ({ req }: { req: IncomingMessage }) => isHostAndOriginLocal(req),
  });
  wss.on("connection", (socket) => {
    socket.on("error", () => {
      // Prevent uncaught socket errors from crashing the daemon process
    });

    safeSend(socket, buildHelloPayload());

    socket.on("message", (raw) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw.toString());
      } catch {
        safeSend(socket, {
          type: "error",
          code: "invalid_message",
          message: "WebSocket frame must be valid JSON",
        });
        return;
      }

      const parsedMsg = DaemonClientMessageSchema.safeParse(parsedJson);
      if (!parsedMsg.success) {
        safeSend(socket, {
          type: "error",
          code: "invalid_message",
          message: parsedMsg.error.issues[0]?.message ?? "Invalid client message",
        });
        return;
      }

      const msg = parsedMsg.data;
      if (msg.type === "request_sync") {
        safeSend(socket, buildHelloPayload());
        return;
      }

      if (msg.type === "update_sidebar_state") {
        void updateSidebarState(msg.patch).catch(() => {
          safeSend(socket, {
            type: "error",
            requestId: msg.requestId,
            code: "persist_failed",
            message: "Failed to persist sidebar state",
          });
        });
      }
    });
  });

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
    getRedactedConfig: () => buildRedactedConfig(config),
    updateConfig,
    revealProviderEnv,
    getSidebarState: () => sidebarState,
    updateSidebarState,
    getCatalog: () => catalog,
    setCatalog: commitCatalog,
    upsertProject,
    upsertWorkspace,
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
    listNativeSessions: (listOptions) => sessionImportService.listNativeSessions(listOptions),
    importAllActiveSessions: (request) => sessionImportService.importAllActiveSessions(request),
    importNativeSession: (request) => sessionImportService.importSingleSession(request),
    listWorkspaces: () => sessionImportService.listWorkspaces(),
    listImportedSessions: (listOptions) => sessionImportService.listImportedSessions(listOptions),
    getSessionTranscript: (sessionId) => sessionImportService.getTranscript(sessionId),
    archiveSession: (sessionId) => sessionImportService.archiveSession(sessionId),
    unarchiveSession: (sessionId) => sessionImportService.unarchiveSession(sessionId),
    async close() {
      await mutationQueue;
      await configWriteQueue;
      await providerRegistry.dispose();
      if (wss) {
        for (const client of wss.clients) {
          client.terminate();
        }
        await new Promise<void>((resolve) => wss?.close(() => resolve()));
      }
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}
