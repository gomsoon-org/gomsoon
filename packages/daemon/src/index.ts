import { copyFolder, ForkError, forkWorkspaceId } from "./chat/fork.js";
import { CliUpdates } from "./providers/cli-updates.js";
import { deviceState } from "./chat/device-state.js";
import { externalActivity } from "./chat/activity.js";
import { inspectCli } from "./providers/cli-installation.js";
import { withPi } from "./providers/pi.js";
import { withMuse } from "./providers/muse.js";
import { withMistralVibe } from "./providers/mistral-vibe.js";
import { withCopilot } from "./providers/copilot.js";
import { withFx } from "./providers/fx.js";
import { withOpenCode } from "./providers/opencode.js";
import { CustomAgents } from "./providers/custom.js";
import type { CustomAgentSecretStore } from "./providers/custom-secrets.js";
import { handoffCommand, handoffs, HandoffError } from "./chat/handoff.js";
import { ChatFrameWriter, SearchRequestSchema } from "@gomsoon/protocol";
import { UsageService } from "./usage/service.js";
import { probe as probeUsage } from "./usage/probe.js";
import { resolveAccountRoots } from "./accounts/isolation.js";
import { commands, files as suggestFiles, folders } from "./suggestions.js";
import { describeGit } from "./worktrees/describe.js";
import { execFileSync } from "node:child_process";
import { overlapsFolder } from "./chat/private-folder.js";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import { installCli } from "./cli/install.js";
import { holdHome } from "./home-lock.js";
import { parseJsonFile } from "./json-file.js";
import { loginItemStatus, setLoginItem, type LoginItemHost } from "./login-item.js";
import { createSchedules, type ScheduleTiming } from "./schedules/index.js";
import { createPlugins } from "./plugins/index.js";
import type { PluginTiming } from "./plugins/process.js";
import { createRequire } from "node:module";

export type { LoginItemHost } from "./login-item.js";
export {
  connectDesktopBridge,
  createDesktopBridgeHost,
  desktopSocketPath,
  readRuntimeInfo,
  removeRuntimeInfo,
  runtimeInfoPath,
  startDesktopBridge,
  writeRuntimeInfo,
  type DaemonRuntimeInfo,
  type DesktopBridgeClient,
  type DesktopBridgeClientHandlers,
  type DesktopBridgeHost,
  type DesktopBridgeServer,
  type LoginItemReading,
  type RemoteOwnerDesk,
} from "./desktop-bridge.js";
import { AgentToolsService } from "./agent-tools/service.js";
import { NotificationCenter } from "./notifications/center.js";
import { Phones } from "./notifications/phones.js";
import { notifyUserTool } from "./notifications/tool.js";
import { preferredChannel, type NotificationSender } from "./notifications/types.js";
export type {
  Notification,
  NotificationDelivery,
  NotificationSender,
  NotificationTarget,
} from "./notifications/types.js";
import { homedir, hostname } from "node:os";
import { extname, join, resolve } from "node:path";
import {
  type Actor,
  ACCOUNT_ID_PATTERN,
  AgentProfileSchema,
  ForkRequestSchema, ForkMessageSchema,
  OpenSideChatRequestSchema,
  RewindChatRequestSchema,
  UpdateSessionGoalRequestSchema,
  CancelTurnRequestSchema,
  CreateChatSessionRequestSchema,
  CreateTerminalRequestSchema,
  CreateWorkspaceRequestSchema,
  UpdateWorkspaceSandboxRequestSchema,
  DaemonClientMessageSchema,
  DaemonConfigPatchSchema,
  DaemonConfigSchema,
  DiscoverDefaultAccountsRequestSchema,
  GitDiffScopeSchema,
  ImportAllActiveSessionsRequestSchema,
  ImportSessionRequestSchema,
  NativeSessionProviderSchema,
  CHAT_PROVIDER_IDS,
  ChatSessionProviderSchema,
  PROVIDER_IDS,
  MAX_RELAY_WIRE_BYTES,
  PROTOCOL_VERSION,
  ProjectSummarySchema,
  ProviderConfigSchema,
  ProviderIdSchema,
  RedactedDaemonConfigSchema,
  RemoteClientFrameSchema,
  RemoteSessionCursorSchema,
  ReorderProviderAccountsRequestSchema,
  SetWorkspaceAccountOrderRequestSchema,
  RespondPermissionRequestSchema,
  RevealEnvRequestSchema,
  SendTurnRequestSchema,
  FollowUpActionSchema,
  FollowUpSettingsSchema,
  MoveChatSessionRequestSchema,
  RenameChatSessionRequestSchema,
  DeleteChatRequestSchema,
  UpdateChatSettingsRequestSchema,
  SidebarCatalogSchema,
  SidebarStatePatchSchema,
  SidebarStateSchema,
  encodePairingUri,
  WorkspaceSummarySchema,
  StartAccountOnboardingRequestSchema,
  StartAccountReauthRequestSchema,
  SubmitAccountOnboardingInputRequestSchema,
  UpdateProviderAccountPatchSchema,
  UpdateProviderAccountPolicyPatchSchema,
  WsClientMessageSchema,
  isSensitiveEnvEntry,
  mergeSidebarStatePatch,
  normalizeRelayWebSocketBaseUrl,
  DEFAULT_RELAY_URL,
  HOSTED_PUSH_URL,
  PushPreferencesPatchSchema,
  PushRegistrationSchema,
  type AccountOnboardingSession,
  type AccountStatus,
  type AccountsState,
  type AgentProfile,
  type ChatSessionState,
  type DaemonConfig,
  type DaemonConfigPatch,
  type ImportAllActiveSessionsRequest,
  type ImportAllActiveSessionsResponse,
  type ImportSessionRequest,
  type ImportedSessionRecord,
  type NativeSessionProvider,
  type NativeSessionsListResponse,
  type NotificationPreferences,
  type PhoneNotificationPreferences,
  type OAuthLoginMode,
  type PairedDevice,
  type RemoteSessionCursor,
  type PairingOfferResponse,
  type ProjectSummary,
  type ProviderAccount,
  type ProviderAccountPolicy,
  type ProviderCatalogSnapshot,
  type ChatSessionProvider,
  type ProviderId,
  type RedactedDaemonConfig,
  type RedactedProviderConfig,
  type RelayStatusSnapshot,
  type SessionTranscript,
  type SidebarCatalog,
  type SidebarState,
  type SidebarStatePatch,
  type StartAccountOnboardingRequest,
  type TerminalSessionSummary,
  type UpdateProviderAccountPatch,
  type UpdateProviderAccountPolicyPatch,
  type WorkspaceDiffResponse,
  type WorkspacePullRequestResponse,
  type WorkspaceRecord,
  type WorkspaceSummary,
} from "@gomsoon/protocol";
import type { SecureChannel } from "@gomsoon/relay";
import { WebSocketServer, type WebSocket } from "ws";
import {
  AccountConflictError,
  AccountManager,
  AccountNotFoundError,
  AccountValidationError,
  OnboardingSessionNotFoundError,
  SymlinkUnavailableError,
  type AccountRoots,
  type RemoveAccountResult,
  type TurnRouterOptions,
} from "./accounts/index.js";
import { attachmentErrorResult, handleAttachmentApi } from "./attachments/routes.js";
import { generateNames } from "./chat/branch-name.js";
import { readReplyFile } from "./chat/reply-file.js";
import { OfficePreviewCache } from "./chat/office/cache.js";
import { OfficePreviewError } from "./chat/office/errors.js";
import { AttachmentError } from "./attachments/store.js";
import {
  ChatRuntimeManager,
  ChatSessionNotFoundError,
  ChatAccessChangedError,
  ChatPromptBlockedError,
  ChatDirectoryError,
  ChatSessionArchivedError,
  ChatSettingsHeldError,
  CommandChangedError,
  ChatSharedError,
  ChatProviderUnavailableError,
  ChatRevisionConflictError,
  ChatTurnConflictError,
  ChatWorkspaceNotFoundError,
  PermissionNotFoundError,
} from "./chat/chat-runtime.js";
import { computeWorkspaceGitDiff, GitDiffError } from "./git/diff-service.js";
import { fetchWorkspacePullRequest } from "./git/pr-service.js";
import {
  ProviderRegistry,
  type BuildProviderLaunchOptions,
  type DiscoverProviderOptions,
  type ProviderRegistryOptions,
  type ProviderLaunchSpec,
} from "./providers/index.js";
import {
  PairingStore,
  loadOrCreateDaemonKeyPair,
  loadOrCreateRelayRoute,
  rotateRelayRoute,
  startDaemonRelayTransport,
  type DaemonRelayTransportController,
} from "./relay/index.js";
import {
  REMOTE_DIFF_PATCH_BYTES,
  changedRecords,
  changedSessions,
  olderRemoteMessages,
  remoteSessionPage,
  toRemoteChatEvent,
  toRemoteChatSummaries,
  toRemoteImportedSessions,
  toRemoteSession,
  remoteChatText,
} from "./relay/remote-view.js";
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
import { PtyTerminalManager } from "./terminal/pty-manager.js";
import { handleWorktreeApi } from "./worktrees/routes.js";
import { RemovingFolders } from "./worktrees/removing.js";
import { SidebarArchive } from "./worktrees/sidebar-archive.js";
import { serveMember, serveOwner } from "./team/channel.js";
import { forgetTeamRequests, ownerDesk, type OwnerDesk } from "./team/commands.js";
import { createSharing, type SharePreview } from "./team/share.js";
import type { Frames } from "./team/wire.js";
import { WorktreeService } from "./worktrees/service.js";
import {
  REMOTE_SIZE_GRACE_MS,
  REMOTE_TERMINAL_WINDOW_CHARS,
  TerminalStreams,
} from "./terminal/terminal-streams.js";

export * from "./accounts/index.js";
export * from "./chat/chat-runtime.js";
export * from "./git/diff-service.js";
export * from "./git/pr-service.js";
export * from "./providers/index.js";
export * from "./relay/index.js";
export * from "./sessions/index.js";
export * from "./terminal/pty-manager.js";

const MAX_JSON_BODY_BYTES = 1024 * 1024;
const MAX_WS_PAYLOAD_BYTES = 1024 * 1024;
const MAX_WS_BUFFERED_BYTES = 4 * 1024 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 25_000;

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

export interface DaemonOptions {
  checkCliUpdates?: boolean;
  homeDir?: string;
  config?: Partial<DaemonConfig>;
  providerAdapters?: ProviderRegistryOptions["adapters"];
  providerRegistrations?: ProviderRegistryOptions["registrations"];
  customAgentSecretStore?: CustomAgentSecretStore;
  baseEnv?: NodeJS.ProcessEnv;
  scannerRoots?: ScannerRoots;
  accountRoots?: Partial<AccountRoots>;
  autoDiscoverDefaultAccounts?: boolean;
  scheduleTiming?: ScheduleTiming;
  /** The app's version, which plugins' requirements are checked against. Defaults to the daemon's. */
  appVersion?: string;
  /** Tests shorten how long plugins are given. */
  pluginTiming?: Partial<PluginTiming>;
  /** Tests shorten the wait for another daemon on the same folder. */
  lockWaitMs?: number;
  /** Lets the app settings turn opening at login on and off. */
  loginItem?: LoginItemHost;
  /** Shows notifications to the user. Without one, none are sent. */
  notificationSender?: NotificationSender;
  /**
   * Whether the user is at this computer, so that phones ring only for what is not opened here.
   * Without it, phones are told at once.
   */
  userIsHere?: () => boolean;
  /** Takes notifications for phones. Tests point this at a local server. */
  pushUrl?: string;
  turnRouterOptions?: Omit<TurnRouterOptions, "accountStore">;
  staticDir?: string;
  allowedOrigins?: string[];
  /** Relay used when none is saved. Tests point this at a local relay. */
  defaultRelayUrl?: string;
}

export interface RunningDaemon {
  host: string;
  port: number;
  homeDir: string;
  getConfig(): DaemonConfig;
  getRedactedConfig(): RedactedDaemonConfig;
  updateConfig(patch: DaemonConfigPatch): Promise<RedactedDaemonConfig>;
  revealProviderEnv(provider: ChatSessionProvider, key: string): string | null;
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
  buildAccountLaunch(
    provider: ProviderId,
    accountId: string,
    options?: Omit<BuildProviderLaunchOptions, "config" | "account">,
  ): Promise<ProviderLaunchSpec>;
  resolveProfileLaunch(
    profileId: string,
    overrides?: Omit<BuildProviderLaunchOptions, "config" | "profile">,
  ): ProviderLaunchSpec;
  getAccountsState(): AccountsState;
  discoverDefaultAccounts(
    providers?: ProviderId[],
    options?: { forceRelink?: boolean },
  ): Promise<AccountsState>;
  reorderProviderAccounts(provider: ProviderId, accountIds: string[]): Promise<AccountsState>;
  setWorkspaceAccountOrder(
    provider: ProviderId,
    workspaceKey: string,
    accountIds: string[],
  ): Promise<AccountsState>;
  clearWorkspaceAccountOrder(provider: ProviderId, workspaceKey: string): Promise<AccountsState>;
  updateProviderAccount(
    provider: ProviderId,
    accountId: string,
    patch: UpdateProviderAccountPatch,
  ): Promise<ProviderAccount>;
  updateProviderAccountPolicy(
    provider: ProviderId,
    patch: UpdateProviderAccountPolicyPatch,
  ): Promise<ProviderAccountPolicy>;
  resetAccountCooldown(provider: ProviderId, accountId: string): Promise<ProviderAccount>;
  setAccountRuntimeStatus(
    provider: ProviderId,
    accountId: string,
    update: {
      status: AccountStatus;
      cooldownUntil?: string | null;
      lastError?: string | null;
      accountHint?: string | null;
    },
  ): Promise<ProviderAccount>;
  removeProviderAccount(provider: ProviderId, accountId: string): Promise<RemoveAccountResult>;
  startAccountOnboarding(
    request: StartAccountOnboardingRequest,
  ): Promise<AccountOnboardingSession>;
  startAccountReauth(
    provider: ProviderId,
    accountId: string,
    options?: { mode?: OAuthLoginMode; timeoutMs?: number },
  ): Promise<AccountOnboardingSession>;
  getAccountOnboardingSession(sessionId: string): AccountOnboardingSession | undefined;
  listAccountOnboardingSessions(): AccountOnboardingSession[];
  submitAccountOnboardingInput(
    sessionId: string,
    input: string,
  ): Promise<AccountOnboardingSession>;
  cancelAccountOnboarding(sessionId: string): Promise<AccountOnboardingSession>;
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
  getRelayStatus(): RelayStatusSnapshot;
  reconnectRelayNow(): void;
  /** Tells phones now of what they would hear once the user had time to look at the Mac. */
  userLeftMac(): void;
  rotateRelayRoute(): Promise<RelayStatusSnapshot>;
  createPairingOffer(options?: { rotate?: boolean; ttlMs?: number }): PairingOfferResponse;
  listPairedDevices(): PairedDevice[];
  revokePairedDevice(deviceId: string): Promise<boolean>;
  listChatSessions(): ChatSessionState[];
  getWorkspaceDiff(workspaceId: string, scope?: "uncommitted" | "branch"): Promise<WorkspaceDiffResponse | null>;
  getWorkspacePullRequest(workspaceId: string): Promise<WorkspacePullRequestResponse | null>;
  listTerminals(workspaceId?: string): TerminalSessionSummary[];
  /** What sharing a project would take in. Records nothing. */
  previewShare(project: string): Promise<SharePreview>;
  /**
   * Shares a project as the owner saw it in the preview `consentRevision` names,
   * and returns the share's ID. The host's own screens alone may ask for this:
   * there is no HTTP or phone route to it.
   */
  startShare(project: string, consentRevision: string): Promise<string>;
  /**
   * Shared projects over team connections. None of it is on the HTTP API or the
   * phone relay, so personal pairing never reaches a shared project's commands.
   */
  team: {
    /** Serves a connection for the member it was authenticated as, until the returned `close`. */
    serve(actor: Actor, channel: Frames): () => void;
    /** For the host's own window alone: sharing, approvals, removal and what is left after the end. */
    owner: OwnerDesk;
    /** The same window as the owner who chats: events, typing, sign-in and files. */
    connectOwner: typeof serveOwner;
  };
  close(): Promise<void>;
}

/** The version in the daemon's package.json, one folder up from this file in src and in dist. */
function daemonVersion(): string {
  return (createRequire(import.meta.url)("../package.json") as { version: string }).version;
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
      let closePromise: Promise<void> | null = null;

  return {};
    }
    throw err;
  }

  const parsed = parseJsonFile(raw, filePath);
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

function isLocalLoopbackAuthorized(
  req: IncomingMessage,
  originOptions: { boundHost?: string; allowedOrigins?: readonly string[] },
): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  const hostHeader = req.headers.host;
  if (typeof hostHeader !== "string" || !LOOPBACK_HOST_HEADER_RE.test(hostHeader.trim())) {
    return false;
  }
  return isDaemonOriginAllowed(req.headers.origin, hostHeader, originOptions);
}

/** Where agents on this computer reach the daemon, if it listens on a loopback address. */
function agentToolsUrl(address: AddressInfo | string | null): string | null {
  if (!address || typeof address === "string") return null;
  const host =
    address.address === "0.0.0.0" || address.address === "127.0.0.1"
      ? "127.0.0.1"
      : address.address === "::" || address.address === "::1"
        ? "[::1]"
        : null;
  return host ? `http://${host}:${address.port}/mcp` : null;
}

const providerError = (err: ChatProviderUnavailableError | ChatSettingsHeldError) => ({
  error: err instanceof ChatSettingsHeldError ? "chat_settings_held" : "provider_unavailable",
  message: err.message,
});

/** The answer to any request that would have run the host's own work in a shared project. */
const sharedProject = (error: ChatSharedError) => ({ error: "shared_project", message: error.message });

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

const CANONICAL_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function extractHostAndPort(hostHeader: string | undefined): {
  hostname: string;
  port: string;
} | null {
  if (!hostHeader) return null;
  try {
    const parsed = new URL(`http://${hostHeader.trim()}`);
    return {
      hostname: parsed.hostname.toLowerCase(),
      port: parsed.port || "80",
    };
  } catch {
    return null;
  }
}

export function isDaemonHostAllowed(
  hostHeader: string | undefined,
  boundHost = "127.0.0.1",
  allowedOrigins?: readonly string[],
): boolean {
  const parsed = extractHostAndPort(hostHeader);
  if (!parsed) return false;
  const host = parsed.hostname;
  const normalizedBound = boundHost.trim().toLowerCase();
  if (CANONICAL_LOOPBACK_HOSTS.has(host)) return true;
  if (host === normalizedBound) return true;
  if (allowedOrigins) {
    for (const origin of allowedOrigins) {
      try {
        if (new URL(origin).hostname.toLowerCase() === host) {
          return true;
        }
      } catch {
        // Ignore malformed configured origins.
      }
    }
  }
  // IP literals cannot be DNS-rebound.
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return isIP(bare) !== 0;
}

export function isExactJsonContentType(contentTypeHeader: string | undefined): boolean {
  if (!contentTypeHeader) return false;
  const essence = contentTypeHeader.split(";")[0]?.trim().toLowerCase() ?? "";
  return essence === "application/json";
}

// Host + Origin validation:
// 1. Always enforce Host allowlist first (blocks DNS rebinding even when Origin === Host or Origin is absent).
// 2. When Origin is present, accept only exact same-origin (matching hostname+port, with canonical
//    loopback equivalence localhost <-> 127.0.0.1 <-> [::1] ONLY on the same port) or explicitly configured origins.
export function isDaemonOriginAllowed(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  options: { boundHost?: string; allowedOrigins?: readonly string[] } = {},
): boolean {
  if (!isDaemonHostAllowed(hostHeader, options.boundHost, options.allowedOrigins)) {
    return false;
  }
  if (!originHeader) return true;

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
    return false;
  }

  if (options.allowedOrigins?.includes(parsedOrigin.origin)) {
    return true;
  }

  const parsedHost = extractHostAndPort(hostHeader);
  if (!parsedHost) return false;

  const originPort = parsedOrigin.port || (parsedOrigin.protocol === "https:" ? "443" : "80");
  const originHost = parsedOrigin.hostname.toLowerCase();

  if (originPort !== parsedHost.port) {
    return false;
  }

  if (originHost === parsedHost.hostname) {
    return true;
  }

  return (
    CANONICAL_LOOPBACK_HOSTS.has(originHost) &&
    CANONICAL_LOOPBACK_HOSTS.has(parsedHost.hostname)
  );
}

function corsHeadersFor(
  req: IncomingMessage,
  originOptions?: { boundHost?: string; allowedOrigins?: readonly string[] },
): Record<string, string> {
  const headers: Record<string, string> = {
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type",
    vary: "origin",
  };
  const origin = req.headers.origin;
  if (
    typeof origin === "string" &&
    isDaemonOriginAllowed(origin, req.headers.host, originOptions)
  ) {
    headers["access-control-allow-origin"] = origin;
  }
  return headers;
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  originOptions?: { boundHost?: string; allowedOrigins?: readonly string[] },
): void {
  res.writeHead(statusCode, {
    "content-type": "application/json",
    ...corsHeadersFor(req, originOptions),
  });
  res.end(JSON.stringify(payload));
}

function sendNoContent(
  req: IncomingMessage,
  res: ServerResponse,
  originOptions?: { boundHost?: string; allowedOrigins?: readonly string[] },
): void {
  res.writeHead(204, corsHeadersFor(req, originOptions));
  res.end();
}

function upsertById<T extends { id: string }>(items: readonly T[], nextItem: T): T[] {
  const idx = items.findIndex((item) => item.id === nextItem.id);
  return idx >= 0
    ? items.map((item, i) => (i === idx ? nextItem : item))
    : [...items, nextItem];
}

function usageRefresh(url: URL) {
  if (url.pathname === "/api/usage") return parseRefreshParam(url);
  const provider = url.searchParams.get("provider");
  const accountId = url.searchParams.get("accountId");
  if (!provider || !accountId) throw new HttpRequestError(400, "Missing usage account");
  return { provider, accountId };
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

/** How long a start waits for a daemon on the same data folder to finish quitting. */
const DEFAULT_LOCK_WAIT_MS = 5_000;

export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  const homeDir = resolveGomsoonHome(options.homeDir);
  // Taken before anything is read, and given up after the last write.
  const release = await holdHome(homeDir, options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS);
  try {
    const daemon = await runDaemon(options, homeDir);
    const close = daemon.close.bind(daemon);
    let closed: Promise<void> | null = null;
    daemon.close = () => (closed ??= close().finally(release));
    return daemon;
  } catch (error) {
    await release();
    throw error;
  }
}

async function runDaemon(options: DaemonOptions, homeDir: string): Promise<RunningDaemon> {
  const officePreviewCache = new OfficePreviewCache({
    cacheDir: join(homeDir, "cache", "office-preview"),
  });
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
    const providers: Partial<Record<ChatSessionProvider, RedactedProviderConfig>> = {};
    for (const providerId of CHAT_PROVIDER_IDS) {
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
      resumeOnStartup: source.resumeOnStartup ?? true,
      catalogRefreshTimeoutMs: source.catalogRefreshTimeoutMs,
      agentTools: source.agentTools,
      notifications: source.notifications,
      safety: source.safety,
    });
  };

  const revealProviderEnv = (provider: ChatSessionProvider, key: string): string | null => {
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
  /** Connections that asked for the state of the sidebar and nothing else. */
  const sidebarSockets = new WeakSet<WebSocket>();

  const frames = new WeakMap<WebSocket | SecureChannel, ChatFrameWriter>();
  const forClient = (client: WebSocket | SecureChannel, message: object) => {
    const writer = frames.get(client);
    if (!writer) return message;
    const event = message as { type: string; sessionId: string; session: ChatSessionState };
    if (event.type === "chat_session_deleted") writer.forget(event.sessionId);
    if (event.type === "chat_session_updated") {
      return writer.write({ type: event.type, session: event.session });
    }
    return message;
  };

  const broadcast = (message: object) => {
    if (!wss) return;
    let payload: string | undefined;
    const { type } = message as { type?: unknown };
    const forSidebar = type === "sidebar_state_updated" || type === "catalog_updated";
    for (const client of wss.clients) {
      if (client.readyState !== client.OPEN) continue;
      if (!forSidebar && sidebarSockets.has(client)) continue;
      if (client.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        client.terminate();
        continue;
      }
      try {
        const frame = forClient(client, message);
        client.send(frame === message ? (payload ??= JSON.stringify(message)) : JSON.stringify(frame));
      } catch {
        client.terminate();
      }
    }
  };

  const daemonBootId = randomUUID();
  const authenticatedRemoteChannels = new Map<
    SecureChannel,
    { deviceId: string; pagedSessions: boolean }
  >();
  const broadcastRemote = (
    message: object,
    only: (client: { pagedSessions: boolean }) => boolean = () => true,
  ) => {
    if (authenticatedRemoteChannels.size === 0) return;
    for (const [channel, client] of authenticatedRemoteChannels) {
      if (!channel.isOpen() || !only(client)) continue;
      const frame = forClient(channel, message);
      const payload = remoteChatText(frame, message,
        text => channel.outboundWireByteLength(text) <= MAX_RELAY_WIRE_BYTES,
        id => frames.get(channel)?.forget(id));
      if (payload === null) continue;
      void channel.send(payload).catch(() => {
        if (frame !== message) channel.close(4002, "chat_send_failed");
      });
    }
  };
  // Accounts, daemon config, relay status, and pairing events use broadcast() and stay on local /ws.
  const broadcastEverywhere = (message: Record<string, unknown>) => {
    broadcast(message);
    broadcastRemote(message);
  };

  const customAgents = new CustomAgents(homeDir, options.customAgentSecretStore);
  const identityDirectory = join(homeDir, "provider-identities");
  const providerRegistry = new ProviderRegistry(() => config, {
    async *agyCatalogFallback() {
      const pool = accountManager.getState().providers.antigravity;
      for (const account of pool.accounts) {
        if (!account.enabled) continue;
        // Listing models does not send a prompt or consume the waiting turn.
        if (account.kind === "isolated" && (account.status === "ready" || account.status === "cooldown")) {
          try {
            yield await accountManager.prepareLaunchOverride("antigravity", account.id);
          } catch {
            // An account may have been removed since the snapshot.
          }
        }
        if (!pool.policy.autoFallbackEnabled) break;
      }
    },
    adapters: options.providerAdapters,
    registrations: [
      ...withOpenCode(withFx(
        withCopilot(withMistralVibe(withMuse(withPi(options.providerRegistrations, identityDirectory, customAgents)), identityDirectory)),
        identityDirectory,
        customAgents,
      ), identityDirectory, customAgents),
      ...customAgents.registrations(),
    ],
    identityDirectory,
    baseEnv: options.baseEnv,
  });

  // Shared with whatever could start work in a folder that is being deleted.
  const removing = new RemovingFolders();
  /** What paired devices were last told about. */
  let knownImportedSessions: ImportedSessionRecord[] = [];
  /** Shared projects. Nothing of the host's own runs in one. */
  const sharing = createSharing({
    ai: {
      pool: () => accountManager.getState().providers.codex,
      discover: () => providerRegistry.discoverProvider("codex"),
      launch: async (id, model) => {
        const account = await accountManager.prepareLaunchOverride("codex", id);
        if (model && await providerRegistry.modelsWithout("codex", account, model)) {
          throw new Error("Model unavailable on the selected account");
        }
        return providerRegistry.buildLaunchSpec("codex", { account });
      },
    },
    homeDir: resolve(homeDir),
    workspaces: {
      allWorkspaces: () => sessionImportService.allWorkspaces(),
      settled: () => sessionImportService.settled(),
    },
    chats: {
      list: () => {
        const loaded = chatRuntime.allSessions().map(({ sessionId, cwd }) => ({ id: sessionId, cwd }));
        const open = new Set(loaded.map((chat) => chat.id));
        const imported = sessionImportService
          .listImportedSessions({ includeArchived: true })
          .filter((record) => !open.has(record.id));
        return [...loaded, ...imported.map(({ id, cwd }) => ({ id, cwd }))].map((chat) => ({
          ...chat,
          archived: chatRuntime.isArchived(chat.id),
        }));
      },
      read: async (sessionId) => {
        const state = await chatRuntime.readSession(sessionId);
        if (!state) return null;
        const record = sessionImportService
          .listImportedSessions({ includeArchived: true })
          .find((found) => found.id === sessionId);
        // There were messages at import and none can be read now.
        const lost = !!record && record.messageCount > 0 && state.messages.length === 0;
        return { state, truncated: state.transcriptTruncated || lost };
      },
      isBusy: (sessionId) =>
        chatRuntime.isBusy(sessionId) || chatRuntime.listSideChatIds(sessionId).some((sideId) => chatRuntime.isBusy(sideId)),
      isArchived: (sessionId) => chatRuntime.isArchived(sessionId),
      waitForIdle: (sessionId) => chatRuntime.waitForIdle(sessionId),
      activeTurn: (sessionId) =>
        chatRuntime.isBusy(sessionId) ? chatRuntime.peekSession(sessionId)?.activeTurnId ?? null : null,
      setArchived: async (sessionId, archived, stops) => {
        // Nothing is awaited from this look until the chat is marked, so no other turn gets in between.
        const turn = chatRuntime.isBusy(sessionId) ? chatRuntime.peekSession(sessionId)?.activeTurnId : null;
        if (archived && turn && turn !== stops) return false;
        if (chatRuntime.peekSession(sessionId)) {
          if (archived) await agentTools.archiveChat(sessionId);
          else await chatRuntime.unarchiveSession(sessionId);
        }
        // An imported chat keeps its mark in the importer, whether or not it is open.
        await agentTools.setImportedArchived(sessionId, archived);
        return true;
      },
    },
    automations: () => schedules!.folders(),
    setups: () => worktrees?.runningSetups() ?? [],
    trees: {
      knows: (cwd) => sessionImportService.knowsFolder(cwd),
      add: (input) => sessionImportService.addWorktreeWorkspace(input),
      removing: removing.has,
    },
  });
  const sessionImportService = await SessionImportService.create({
    homeDir,
    scannerRoots: options.scannerRoots,
    isRemoving: removing.has,
    isShared: sharing.blocks,
    onWorkspaceOpened: (workspace) => sharing.trees.opened(workspace),
    onStateChanged: (snapshot) => {
      const message = { type: "sessions_updated", workspaces: snapshot.workspaces };
      const known = knownImportedSessions;
      knownImportedSessions = snapshot.importedSessions;
      broadcast({ ...message, changedSessions: changedRecords(known, snapshot.importedSessions) });
      if (authenticatedRemoteChannels.size === 0) return;
      const changed = changedSessions(known, snapshot.importedSessions);
      broadcastRemote(
        // Without a list the device reads it again, page by page.
        { ...message, ...(changed ? { changedSessions: changed } : { sessionsChanged: true }) },
        (client) => client.pagedSessions,
      );
      broadcastRemote(
        { ...message, importedSessions: toRemoteImportedSessions(snapshot.importedSessions) },
        (client) => !client.pagedSessions,
      );
    },
  });
  knownImportedSessions = sessionImportService.listImportedSessions({ includeArchived: true });
  // Before anything can ask for work.
  await sharing.open();

  const daemonKeyPairBundle = await loadOrCreateDaemonKeyPair(homeDir);
  let relayRouteIdentity = await loadOrCreateRelayRoute(homeDir);
  const pairingStore = await PairingStore.create(homeDir);
  const phones = await Phones.create({
    homeDir,
    url: options.pushUrl ?? HOSTED_PUSH_URL,
    isPaired: (deviceId) => pairingStore.hasDevice(deviceId),
  });
  const daemonHostName = hostname() || "Gomsoon Mac";
  const relayUrlInUse = () => config.relayUrl ?? options.defaultRelayUrl ?? DEFAULT_RELAY_URL;
  let inviteExpiryTimer: NodeJS.Timeout | undefined;

  let relayController: DaemonRelayTransportController | null = null;
  let activeRelayUrl: string | undefined;

  const broadcastRelayStatus = (relayStatus: RelayStatusSnapshot) => {
    broadcast({ type: "relay_status_updated", relayStatus });
  };
  const broadcastPairedDevices = (pairedDevices: PairedDevice[]) => {
    broadcast({ type: "paired_devices_updated", pairedDevices });
  };

  let relayInitError: string | null = null;
  /** The form a running transport reports, so the address reads the same whether or not the relay is up. */
  const relayUrlShown = () => {
    try {
      return normalizeRelayWebSocketBaseUrl(relayUrlInUse());
    } catch {
      return relayUrlInUse();
    }
  };
  const getRelayStatus = (): RelayStatusSnapshot => {
    if (relayController) {
      return relayController.getStatus();
    }
    return {
      status: relayInitError ? "error" : "disabled",
      relayUrl: relayUrlShown(),
      routeId: relayRouteIdentity.routeId,
      daemonPublicKey: daemonKeyPairBundle.publicKeyB64,
      keyFingerprint: daemonKeyPairBundle.keyFingerprint,
      connectedClients: 0,
      reconnectAttempt: 0,
      lastConnectedAt: null,
      lastError: relayInitError,
    };
  };

  /** A shared project's chats are put away and brought back for the whole team, by a team request only. */
  const refuseSharedChat = (sessionId: string): void => {
    const cwd = chatRuntime.peekSession(sessionId)?.cwd ??
      sessionImportService.listImportedSessions({ includeArchived: true }).find((s) => s.id === sessionId)?.cwd;
    if (cwd && sharing.blocks(cwd)) throw new ChatSharedError();
  };

  const suggestionRoots = resolveAccountRoots(options.accountRoots);

  /** Workspaces, chat, diffs, and terminals: the same routes for local HTTP and paired devices. */
  let messageIndex: import("./message-search.js").MessageIndex | undefined;
  const searchMessages = async (body:unknown) => {
    const parsed=SearchRequestSchema.safeParse(body);
    if(!parsed.success)return {status:400,body:{error:"invalid_search"}};
    const {query,order,limit,project}=parsed.data;
    if(!messageIndex){
      const {MessageIndex}=await import("./message-search.js");
      const directory=join(homeDir,"search");
      await mkdir(directory,{recursive:true,mode:0o700});
      messageIndex??=new MessageIndex(join(directory,"messages-v1.sqlite"));
    }
    const folders=sessionImportService.allWorkspaces();
    const names=new Map(folders.map(w=>[w.id,w.name]));
    const hidden=new Set(folders.flatMap(w=>w.archiveGroup?.sessionIds??[]));
    const imported=sessionImportService.listImportedSessions({includeArchived:true});
    const byId=new Map(imported.map(c=>[c.id,c]));
    const chats=chatRuntime.listSidebarSummaries().map(c=>{
      const record=byId.get(c.sessionId);
      byId.delete(c.sessionId);
      return {id:c.sessionId, provider:c.provider,status:c.status,
        archived:Boolean(c.archivedAt||record?.archivedAt||hidden.has(c.sessionId)),
        workspaceName:names.get(c.projectId??c.workspaceId)??"Recents",
        version:[c.updatedAt,c.revision,record?.updatedAt].join("/")};
    });
    const remaining=Array.from(byId.values(),c=>({id:c.id,provider:c.provider,status:"idle",
      archived:Boolean(c.archivedAt||hidden.has(c.id)),workspaceName:names.get(c.workspaceId)??"Recents",
      version:c.updatedAt+"/"+c.messageCount}));
    const ready=messageIndex.sync([...chats,...remaining],async id=>
      await chatRuntime.readSearchMessages(id)??(await sessionImportService.getTranscript(id))?.messages.map(m=>({...m,timestamp:m.timestamp??byId.get(id)?.updatedAt??""}))??null);
    await Promise.race([ready,new Promise<void>(done=>setTimeout(done,35))]);
    return {status:200,body:await messageIndex.search(query,order,limit,project)};
  };

  const handleAgentApi = async (
    method: string,
    url: URL,
    readBody: (options?: { allowEmpty?: boolean }) => Promise<unknown>,
    options: {
      localOwner?: boolean;
      maxDiffPatchBytes?: number;
      viewSession?: (session: ChatSessionState) => ChatSessionState;
    } = {},
  ): Promise<{ status: number; body: unknown } | null> => {
    if(method==="POST" && url.pathname==="/api/chat/search")return searchMessages(await readBody());
    const viewSession = options.viewSession ?? ((session: ChatSessionState) => session);
    const pathname = url.pathname;

    if (method === "POST" && pathname.startsWith("/api/archive/")) {
      return sidebarArchive.handle(pathname, await readBody());
    }
    const scheduleResponse = await schedules!.handleApi(method, pathname, readBody);
    if (scheduleResponse) return scheduleResponse;
    const pluginResponse = await plugins!.handleApi(method, pathname, readBody);
    if (pluginResponse) return pluginResponse;

    const worktreeResponse = await handleWorktreeApi(worktrees!, method, pathname, readBody);
    if (worktreeResponse) return worktreeResponse;

    if (method === "GET" && pathname === "/api/folders") {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) return { status: 400, body: { error: "invalid_offset" } };
      try {
        const home = suggestionRoots.homeDir;
        return { status: 200, body: await folders(home, url.searchParams.get("path"), offset) };
      } catch {
        return { status: 400, body: { error: "folder_unavailable", message: "Cannot open that folder. Check its location and permissions." } };
      }
    }

    if (method === "GET" && pathname === "/api/suggestions") {
      const workspaceId = url.searchParams.get("workspaceId");
      let cwd: string | null = null;
      if (workspaceId) {
        const workspace = sessionImportService.listWorkspaces().find((w) => w.id === workspaceId && !w.archivedAt);
        if (!workspace) return { status: 404, body: { error: "workspace_not_found" } };
        cwd = workspace.cwd;
      }
      const kind = url.searchParams.get("kind");
      const provider = ChatSessionProviderSchema.safeParse(url.searchParams.get("provider"));
      if (kind === "slash" && provider.success) {
        return { status: 200, body: { items: await commands(cwd, provider.data, suggestionRoots) } };
      }
      if (kind === "file") {
        const items = cwd ? await suggestFiles(cwd, url.searchParams.get("q") ?? "") : [];
        return { status: 200, body: { items } };
      }
      return { status: 400, body: { error: "invalid_suggestion_request" } };
    }

    const suggestions = /^\/api\/chat\/sessions\/([^/]+)\/suggestions$/.exec(pathname);
    if (method === "GET" && suggestions) {
      const session = await chatRuntime.getSession(safeDecodePathParam(suggestions[1]!));
      if (!session || session.archivedAt) return { status: 404, body: { error: "chat_not_found" } };
      const kind = url.searchParams.get("kind");
      const provider = ChatSessionProviderSchema.safeParse(url.searchParams.get("provider"));
      if (kind === "slash" && provider.success) {
        return { status: 200, body: { items: await commands(session.cwd, provider.data, suggestionRoots) } };
      }
      if (kind === "file") {
        const items = await suggestFiles(session.cwd, url.searchParams.get("q") ?? "");
        return { status: 200, body: { items } };
      }
      return { status: 400, body: { error: "invalid_suggestion_request" } };
    }

    if (method === "GET" && pathname === "/api/workspaces") {
      return { status: 200, body: { workspaces: sessionImportService.listWorkspaces() } };
    }

    if (method === "POST" && pathname === "/api/workspaces") {
      const body = await readBody();
      const parsed = CreateWorkspaceRequestSchema.safeParse(body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_workspace_request",
            message: parsed.error.issues[0]?.message ?? "Invalid workspace request",
          },
        };
      }
      try {
        const result = await sessionImportService.createWorkspace(parsed.data);
        const workspace = { ...result.workspace, git: describeGit(result.workspace.cwd) };
        return { status: result.created ? 201 : 200, body: { ...result, workspace } };
      } catch (err) {
        if (err instanceof WorkspaceMismatchError) {
          return { status: 400, body: { error: "invalid_workspace_cwd", message: err.message } };
        }
        throw err;
      }
    }

    const wsSandboxMatch = /^\/api\/workspaces\/([^/]+)\/sandbox$/.exec(pathname);
    if (method === "PATCH" && wsSandboxMatch) {
      const workspaceId = safeDecodePathParam(wsSandboxMatch[1]!);
      const body = await readBody();
      const parsed = UpdateWorkspaceSandboxRequestSchema.safeParse(body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_sandbox_request",
            message: parsed.error.issues[0]?.message ?? "Invalid sandbox mode request",
          },
        };
      }
      const updated = await sessionImportService.setWorkspaceSandboxMode(
        workspaceId,
        parsed.data.sandboxMode,
      );
      if (!updated) {
        return { status: 404, body: { error: "workspace_not_found" } };
      }
      const workspace = { ...updated, git: describeGit(updated.cwd) };
      return { status: 200, body: { workspace } };
    }

    const wsPrMatch = /^\/api\/workspaces\/([^/]+)\/pr$/.exec(pathname);
    if (method === "GET" && wsPrMatch) {
      const workspaceId = safeDecodePathParam(wsPrMatch[1]!);
      const workspace = sessionImportService.getWorkspace(workspaceId);
      if (!workspace) {
        return { status: 404, body: { error: "workspace_not_found" } };
      }
      const pr = await fetchWorkspacePullRequest({
        workspaceId: workspace.id,
        cwd: workspace.cwd,
      });
      return { status: 200, body: pr };
    }

    const wsDiffMatch = /^\/api\/workspaces\/([^/]+)\/diff$/.exec(pathname);
    if (method === "GET" && wsDiffMatch) {
      const workspaceId = safeDecodePathParam(wsDiffMatch[1]!);
      const workspace = sessionImportService.getWorkspace(workspaceId);
      if (!workspace) {
        return { status: 404, body: { error: "workspace_not_found" } };
      }
      const rawScope = url.searchParams.get("scope") ?? "uncommitted";
      const parsedScope = GitDiffScopeSchema.safeParse(rawScope);
      if (!parsedScope.success) {
        return {
          status: 400,
          body: {
            error: "invalid_diff_scope",
            message: "Query parameter 'scope' must be 'uncommitted' or 'branch'",
          },
        };
      }
      try {
        const diff = await computeWorkspaceGitDiff({
          workspaceId: workspace.id,
          cwd: workspace.cwd,
          scope: parsedScope.data,
          maxTotalPatchBytes: options.maxDiffPatchBytes,
        });
        return { status: 200, body: diff };
      } catch (err) {
        if (err instanceof GitDiffError) {
          return { status: 502, body: { error: "git_diff_failed", message: err.message } };
        }
        throw err;
      }
    }

    if (method === "GET" && pathname === "/api/activity") {
      const groups = chatRuntime.activityGroups();
      const rows = groups.flatMap(group => group.rows);
      const [unknown, connected] = await Promise.all([
        externalActivity(rows).catch(() => null),
        deviceState(rows.map(row => row.target)),
      ]);
      const current = chatRuntime.activityGroups(connected);
      if (unknown?.length) current.push({sessionId:null,rows:unknown});
      return {status:200, body:{groups:current, partial:unknown === null}};
    }

    if (method === "GET" && pathname === "/api/chat/sessions") {
      const sessions = url.searchParams.get("sidebar") === "1"
        ? chatRuntime.listSidebarSummaries()
        : chatRuntime.listSessions();
      return { status: 200, body: { sessions: sessions.map(viewSession) } };
    }

    if (method === "POST" && pathname === "/api/chat/sessions") {
      const body = await readBody();
      const parsed = CreateChatSessionRequestSchema.safeParse(body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_chat_session",
            message: parsed.error.issues[0]?.message ?? "Invalid chat session request",
          },
        };
      }
      try {
        const session = await chatRuntime.createSession(parsed.data, { localOwner: options.localOwner });
        return { status: 201, body: { session: viewSession(session) } };
      } catch (err) {
        if (err instanceof ChatWorkspaceNotFoundError) {
          return { status: 404, body: { error: "workspace_not_found", message: err.message } };
        }
        throw err;
      }
    }

    const titleMatch = /^\/api\/chat\/sessions\/([^/]+)\/title$/.exec(pathname);
    if (method === "POST" && titleMatch) {
      const sessionId = safeDecodePathParam(titleMatch[1]!);
      const parsed = RenameChatSessionRequestSchema.safeParse(await readBody());
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_chat_title",
            message: parsed.error.issues[0]?.message ?? "Invalid chat title",
          },
        };
      }
      const existing = await chatRuntime.getSession(sessionId);
      if (!existing) {
        return { status: 404, body: { error: "chat_session_not_found" } };
      }
      refuseSharedChat(sessionId);
      if (chatRuntime.isArchived(sessionId)) {
        return { status: 409, body: { error: "chat_session_archived", message: "Chat session is archived" } };
      }
      try {
        const renamed = await chatRuntime.setSessionTitle(sessionId, parsed.data.title, false);
        if (!renamed) {
          return { status: 409, body: { error: "chat_rename_refused", message: "Could not rename this chat." } };
        }
        const updated = chatRuntime.peekSession(sessionId);
        if (!updated) return { status: 404, body: { error: "chat_session_not_found" } };
        return { status: 200, body: { renamed, session: viewSession(updated) } };
      } catch (err) {
        if (err instanceof ChatSessionNotFoundError) {
          return { status: 404, body: { error: "chat_session_not_found" } };
        }
        throw err;
      }
    }

    const goalMatch = /^\/api\/chat\/sessions\/([^/]+)\/goal$/.exec(pathname);
    if (method === "PUT" && goalMatch) {
      const sessionId = safeDecodePathParam(goalMatch[1]!);
      const parsed = UpdateSessionGoalRequestSchema.safeParse(await readBody());
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_session_goal",
            message: parsed.error.issues[0]?.message ?? "Invalid session goal",
          },
        };
      }
      const existing = await chatRuntime.getSession(sessionId);
      if (!existing) {
        return { status: 404, body: { error: "chat_session_not_found" } };
      }
      refuseSharedChat(sessionId);
      if (chatRuntime.isArchived(sessionId)) {
        return { status: 409, body: { error: "chat_session_archived", message: "Chat session is archived" } };
      }
      try {
        const updated = await chatRuntime.updateSessionGoal(sessionId, parsed.data, "user");
        return { status: 200, body: { session: viewSession(updated) } };
      } catch (err) {
        if (err instanceof ChatSessionNotFoundError) {
          return { status: 404, body: { error: "chat_session_not_found" } };
        }
        if (err instanceof ChatSessionArchivedError) {
          return { status: 409, body: { error: "chat_session_archived", message: "Chat session is archived" } };
        }
        throw err;
      }
    }

    const moveMatch = /^\/api\/chat\/sessions\/([^/]+)\/move$/.exec(pathname);
    if (method === "POST" && moveMatch) {
      const parsed = MoveChatSessionRequestSchema.safeParse(await readBody());
      if (!parsed.success) return { status: 400, body: { error: "invalid_chat_move" } };
      try {
        const session = await chatRuntime.moveSession(safeDecodePathParam(moveMatch[1]!), parsed.data);
        return { status: 200, body: { session: viewSession(session) } };
      } catch (err) {
        if (err instanceof ChatSessionNotFoundError) {
          return { status: 404, body: { error: "chat_session_not_found", message: err.message } };
        }
        if (err instanceof ChatWorkspaceNotFoundError) {
          return { status: 404, body: { error: "workspace_not_found", message: err.message } };
        }
        if (err instanceof ChatRevisionConflictError) {
          return { status: 409, body: { error: "chat_revision_conflict", message: err.message } };
        }
        if (err instanceof ChatTurnConflictError) {
          return { status: 409, body: { error: "turn_already_running", message: err.message } };
        }
        if (err instanceof ChatSessionArchivedError) {
          return { status: 409, body: { error: "chat_session_archived", message: err.message } };
        }
        throw err;
      }
    }

    const chatSessionMatch = /^\/api\/chat\/sessions\/([^/]+)$/.exec(pathname);
    if (method === "GET" && chatSessionMatch) {
      const sessionId = safeDecodePathParam(chatSessionMatch[1]!);
      const session = await chatRuntime.getSession(sessionId);
      if (!session) {
        return { status: 404, body: { error: "chat_session_not_found" } };
      }
      return { status: 200, body: { session: viewSession(session) } };
    }

    if (method === "PATCH" && chatSessionMatch) {
      const sessionId = safeDecodePathParam(chatSessionMatch[1]!);
      const parsed = UpdateChatSettingsRequestSchema.safeParse(await readBody());
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_chat_settings",
            message: parsed.error.issues[0]?.message ?? "Invalid chat settings",
          },
        };
      }
      try {
        const session = await chatRuntime.updateSettings(sessionId, parsed.data, options.localOwner);
        return { status: 200, body: { session: viewSession(session) } };
      } catch (err) {
        if (err instanceof ChatSettingsHeldError) {
          return { status: 409, body: { error: "chat_settings_held", message: err.message } };
        }
        if (err instanceof ChatSessionNotFoundError) {
          return { status: 404, body: { error: "chat_session_not_found", message: err.message } };
        }
        if (err instanceof ChatSessionArchivedError) {
          return { status: 409, body: { error: "chat_session_archived", message: err.message } };
        }
        throw err;
      }
    }

    const deletion = /^\/api\/chat\/sessions\/([^/]+)\/delete$/.exec(pathname);
    if (deletion && (method === "GET" || method === "POST")) {
      const id = safeDecodePathParam(deletion[1]!);
      if (method === "GET") {
        if (!chatRuntime.peekSession(id) &&
            !sessionImportService.listImportedSessions({ includeArchived: true }).some(s => s.id === id)) {
          return { status: 404, body: { error: "chat_session_not_found" } };
        }
        return { status: 200, body: { folder: await chatRuntime.deletionFolder(id) } };
      }
      const choice = DeleteChatRequestSchema.safeParse(await readBody());
      refuseSharedChat(id);
      if (!choice.success) return { status: 400, body: { error: "invalid_chat_deletion" } };
      const deletedIds: string[] = [];
      try {
        const outcome = await chatRuntime.deleteSession(id, choice.data.trash, deletedIds);
        return { status: 200, body: { outcome } };
      } catch (error) {
        if (error instanceof ChatSessionNotFoundError) {
          return { status: 404, body: { error: "chat_session_not_found" } };
        }
        return { status: 409, body: { error: "delete_failed", message: "Could not stop or delete this chat. Try again." } };
      } finally {
        for (const deletedId of deletedIds) {
          ptyManager.closeChat(deletedId);
          broadcastEverywhere({ type: "chat_session_deleted", sessionId: deletedId });
          await agentTools.chatDeleted(deletedId).catch(() => console.warn("Could not clear chat notifications"));
        }
      }
    }

    const chatArchiveMatch = /^\/api\/chat\/sessions\/([^/]+)\/(archive|archive-if-idle)$/.exec(pathname);
    if (method === "POST" && chatArchiveMatch) {
      const id = safeDecodePathParam(chatArchiveMatch[1]!);
      const session = chatRuntime.peekSession(id);
      if (!session) return { status: 404, body: { error: "chat_session_not_found" } };
      if (chatArchiveMatch[2] === "archive-if-idle") {
        const raw = url.searchParams.get("revision");
        if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
          return { status: 400, body: { error: "invalid_revision" } };
        }
        try {
          if (!session.archivedAt) await agentTools.archiveChat(id, Number(raw));
        } catch (error) {
          if (error instanceof ChatRevisionConflictError || error instanceof ChatTurnConflictError) {
            return { status: 409, body: { error: "chat_changed" } };
          }
          throw error;
        }
      } else if (!session.archivedAt) await agentTools.archiveChat(id);
      return { status: 200, body: { session: viewSession(chatRuntime.peekSession(id)!) } };
    }

    // An archived chat, such as a finished schedule run, that the user opens and continues.
    const chatRestoreMatch = /^\/api\/chat\/sessions\/([^/]+)\/unarchive$/.exec(pathname);
    if (method === "POST" && chatRestoreMatch) {
      const sessionId = safeDecodePathParam(chatRestoreMatch[1]!);
      if (!chatRuntime.peekSession(sessionId)) {
        return { status: 404, body: { error: "chat_session_not_found" } };
      }
      refuseSharedChat(sessionId);
      await chatRuntime.unarchiveSession(sessionId);
      return { status: 200, body: { session: viewSession(chatRuntime.peekSession(sessionId)!) } };
    }

    const attachmentResponse = await handleAttachmentApi(method, url, readBody, chatRuntime);
    if (attachmentResponse) return attachmentResponse;

    const resumeMatch = /^\/api\/chat\/sessions\/([^/]+)\/resume-interrupted$/.exec(pathname);
    if (method === "POST" && resumeMatch) {
      const accepted = chatRuntime.resumeInterrupted(safeDecodePathParam(resumeMatch[1]!));
      return { status: accepted ? 200 : 409, body: { accepted } };
    }

    const resumeLoopMatch = /^\/api\/chat\/sessions\/([^/]+)\/resume-loop$/.exec(pathname);
    if (method === "POST" && resumeLoopMatch) {
      const sessionId = safeDecodePathParam(resumeLoopMatch[1]!);
      if (!chatRuntime.peekSession(sessionId)) {
        return { status: 404, body: { error: "chat_session_not_found" } };
      }
      refuseSharedChat(sessionId);
      const result = await chatRuntime.resumeLoopPause(sessionId);
      if (!result) return { status: 409, body: { error: "loop_not_paused" } };
      return { status: 200, body: { session: viewSession(result.session), turnId: result.turnId } };
    }

    const dismissLoopMatch = /^\/api\/chat\/sessions\/([^/]+)\/dismiss-loop$/.exec(pathname);
    if (method === "POST" && dismissLoopMatch) {
      const sessionId = safeDecodePathParam(dismissLoopMatch[1]!);
      if (!chatRuntime.peekSession(sessionId)) {
        return { status: 404, body: { error: "chat_session_not_found" } };
      }
      refuseSharedChat(sessionId);
      const session = await chatRuntime.dismissLoopPause(sessionId);
      if (!session) return { status: 409, body: { error: "loop_not_paused" } };
      return { status: 200, body: { session: viewSession(session) } };
    }

    if (pathname === "/api/chat/follow-up-settings") {
      if (method === "GET") return { status: 200, body: chatRuntime.getFollowUpSettings() };
      if (method === "PATCH") {
        const parsed = FollowUpSettingsSchema.partial().strict().safeParse(await readBody());
        if (!parsed.success || !Object.keys(parsed.data).length) {
          return { status: 400, body: { error: "invalid_follow_up_settings" } };
        }
        return { status: 200, body: await chatRuntime.updateFollowUpSettings(parsed.data) };
      }
    }

    const followUpMatch = /^\/api\/chat\/sessions\/([^/]+)\/follow-ups$/.exec(pathname);
    if (method === "POST" && followUpMatch) {
      const parsed = FollowUpActionSchema.safeParse(await readBody());
      if (!parsed.success) return { status: 400, body: { error: "invalid_follow_up" } };
      try {
        const session = await chatRuntime.followUp(safeDecodePathParam(followUpMatch[1]!), parsed.data);
        return { status: 200, body: { session: viewSession(session) } };
      } catch (error) {
        if (error instanceof ChatSessionNotFoundError) return { status: 404, body: { error: "session_not_found" } };
        if (error instanceof ChatTurnConflictError) return { status: 409, body: { error: "queue_changed" } };
        if (error instanceof ChatPromptBlockedError) {
          return { status: 400, body: { error: "prompt_blocked", message: error.message } };
        }
        return { status: 409, body: { error: "follow_up_failed", message: "Could not apply the change. Check the queue." } };
      }
    }

    const fileMatch = /^\/api\/chat\/sessions\/([^/]+)\/reply-file$/.exec(pathname);
    if (method === "POST" && fileMatch) {
      if (options.localOwner === false) return { status: 403, body: { error: "forbidden" } };
      const session = await chatRuntime.getSession(safeDecodePathParam(fileMatch[1]!));
      if (session && !sharing.blocks(session.cwd)) {
        try {
          const chunk = await readReplyFile(session, await readBody(), { officeCache: officePreviewCache });
          if (chunk && !sharing.blocks(session.cwd)) return { status: 200, body: chunk };
        } catch (err) {
          if (err instanceof OfficePreviewError) {
            return { status: err.status, body: { error: err.code, message: err.message } };
          }
          throw err;
        }
      }
      return { status: 404, body: { error: "file_unavailable", message: "File unavailable" } };
    }

    const chatTurnMatch = /^\/api\/chat\/sessions\/([^/]+)\/turns$/.exec(pathname);
    if (method === "POST" && chatTurnMatch) {
      const sessionId = safeDecodePathParam(chatTurnMatch[1]!);
      const body = await readBody();
      const parsed = SendTurnRequestSchema.safeParse(body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_turn_request",
            message: parsed.error.issues[0]?.message ?? "Invalid turn request",
          },
        };
      }
      try {
        // Devices widen access through a settings change, never through a message.
        const result = handoffCommand.test(parsed.data.prompt)
          ? await transferChat(sessionId, parsed.data)
          : await chatRuntime.sendTurn(sessionId, parsed.data, { noWiderAccess: true, localOwner: options.localOwner });
        return {
          status: 202,
          body: { session: viewSession(result.session), turnId: result.turnId },
        };
      } catch (err) {
        if (err instanceof CommandChangedError) return {
          status: 409, body: {error:"command_changed", message:err.message, commandVersion:err.commandVersion},
        };
        if (err instanceof HandoffError) return { status: 409, body: { error: "handoff_failed", message: err.message } };
        if (err instanceof ChatSessionNotFoundError) {
          return { status: 404, body: { error: "chat_session_not_found", message: err.message } };
        }
        if (err instanceof ChatSessionArchivedError) {
          return { status: 409, body: { error: "chat_session_archived", message: err.message } };
        }
        if (err instanceof ChatDirectoryError) {
          return { status: 409, body: { error: "chat_directory_unavailable", message: err.message } };
        }
        if (err instanceof ChatAccessChangedError) {
          return { status: 409, body: { error: "access_mode_changed", message: err.message } };
        }
        if (err instanceof ChatPromptBlockedError) {
          return { status: 400, body: { error: "prompt_blocked", message: err.message } };
        }
        if (err instanceof ChatTurnConflictError) {
          return { status: 409, body: { error: "turn_already_running", message: err.message } };
        }
        if (err instanceof AttachmentError) return attachmentErrorResult(err);
        throw err;
      }
    }

    const sideChatMatch = /^\/api\/chat\/sessions\/([^/]+)\/side-chat$/.exec(pathname);
    if (method === "POST" && sideChatMatch) {
      const id = safeDecodePathParam(sideChatMatch[1]!);
      const body = await readBody();
      const parsed = OpenSideChatRequestSchema.safeParse(body);
      if (!parsed.success) return { status: 400, body: { error: "invalid_side_chat_request" } };
      try {
        const session = await chatRuntime.openSideChat(id, parsed.data);
        return { status: 201, body: { session } };
      } catch (err) {
        if (err instanceof ChatSessionNotFoundError) return { status: 404, body: { error: "session_not_found" } };
        if (err instanceof ChatSessionArchivedError) return { status: 409, body: { error: "session_archived" } };
        if (err instanceof ChatTurnConflictError) return { status: 409, body: { error: "turn_already_running" } };
        if (err instanceof ChatAccessChangedError) return { status: 409, body: { error: "access_mode_changed", message: err.message } };
        throw err;
      }
    }

    const forkMatch = /^\/api\/chat\/sessions\/([^/]+)\/(fork-preview|fork)$/.exec(pathname);
    if (method === "POST" && forkMatch) {
      const id = safeDecodePathParam(forkMatch[1]!);
      refuseSharedChat(id);
      const body = await readBody();
      try {
        if (forkMatch[2] === "fork-preview") {
          const parsed = ForkMessageSchema.safeParse(body);
          if (!parsed.success) return { status: 400, body: { error: "invalid_fork_request" } };
          const retry = ForkRequestSchema.safeParse(body);
          return { status: 200, body: await chatRuntime.previewFork(id, parsed.data.messageId, retry.data) };
        }
        const parsed = ForkRequestSchema.safeParse(body);
        if (!parsed.success) return { status: 400, body: { error: "invalid_fork_request" } };
        const release = removing.beginTool(chatRuntime.peekSession(id)?.cwd ?? "");
        try {
          const session = await chatRuntime.fork(id, parsed.data, async (cwd, plan) => {
            const forkId = forkWorkspaceId(id, cwd, parsed.data);
            const prior = sessionImportService.getWorkspace(forkId);
            if (prior) {
              if (prior.archivedAt || !((await stat(prior.cwd)).isDirectory()) || sharing.blocks(prior.cwd)) {
                throw new ForkError("The previous fork workspace is unavailable.");
              }
              return prior.id;
            }
            if (plan.kind === "git" && plan.commit) {
              const made = await worktrees!.create(cwd, { branch: { kind: "new", base: plan.commit } }, forkId);
              if (!made.created || made.workspace.worktree?.baseCommit !== plan.commit) {
                throw new ForkError("Could not start a new worktree at the selected commit.");
              }
              return made.workspace.id;
            }
            const path = await copyFolder(cwd, homeDir, plan);
            const made = await sessionImportService.createWorkspace({ cwd: path }, forkId);
            if (!made.created) throw new ForkError("Could not create a separate workspace.");
            return made.workspace.id;
          });
          return { status: 201, body: { session: viewSession(session) } };
        } finally {
          release();
        }
      } catch (error) {
        if (error instanceof ChatSharedError) throw error;
        const message = error instanceof ForkError ? error.message :
          "Could not create the fork. Check folder access and free space, then try again.";
        return { status: 409, body: { error: "fork_failed", message } };
      }
    }

    const rewindMatch = /^\/api\/chat\/sessions\/([^/]+)\/rewind$/.exec(pathname);
    if (method === "POST" && rewindMatch) {
      const parsed = RewindChatRequestSchema.safeParse(await readBody());
      if (!parsed.success) return { status: 400, body: { error: "invalid_rewind_request" } };
      try {
        const session = await chatRuntime.rewind(safeDecodePathParam(rewindMatch[1]!), parsed.data);
        return { status: 200, body: { session: viewSession(session) } };
      } catch (err) {
        if (err instanceof ChatSharedError) throw err;
        const message = err instanceof ChatRevisionConflictError || err instanceof ChatTurnConflictError
          ? "The chat changed or is busy. Refresh it and try again."
          : "Could not rewind this chat. Check the provider checkpoint and your working files.";
        return { status: err instanceof ChatSessionNotFoundError ? 404 : 409, body: { error: "rewind_failed", message } };
      }
    }

    const chatCancelMatch = /^\/api\/chat\/sessions\/([^/]+)\/cancel$/.exec(pathname);
    if (method === "POST" && chatCancelMatch) {
      const sessionId = safeDecodePathParam(chatCancelMatch[1]!);
      const parsed = CancelTurnRequestSchema.safeParse(await readBody({ allowEmpty: true }));
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_cancel_request",
            message: parsed.error.issues[0]?.message ?? "Invalid cancel request",
          },
        };
      }
      const cancelled = await chatRuntime.cancelTurn(sessionId, "user_cancel", parsed.data.turnId);
      return { status: 200, body: { cancelled } };
    }

    // Antigravity has no accounts to reset, so "Retry now" wakes the chat's own wait.
    const chatRetryQuotaMatch = /^\/api\/chat\/sessions\/([^/]+)\/retry-quota$/.exec(pathname);
    if (method === "POST" && chatRetryQuotaMatch) {
      const sessionId = safeDecodePathParam(chatRetryQuotaMatch[1]!);
      return { status: 200, body: { retried: chatRuntime.retryQuotaWait(sessionId) } };
    }

    const chatPermMatch = /^\/api\/chat\/sessions\/([^/]+)\/permissions\/([^/]+)$/.exec(
      pathname,
    );
    if (method === "POST" && chatPermMatch) {
      const sessionId = safeDecodePathParam(chatPermMatch[1]!);
      const permissionId = safeDecodePathParam(chatPermMatch[2]!);
      const body = await readBody();
      const parsed = RespondPermissionRequestSchema.safeParse(body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_permission_decision",
            message: parsed.error.issues[0]?.message ?? "Invalid permission decision",
          },
        };
      }
      try {
        const permission = await chatRuntime.respondPermission(
          sessionId,
          permissionId,
          parsed.data.decision,
          parsed.data.confirmedForm,
          options.localOwner,
        );
        return { status: 200, body: { permission } };
      } catch (err) {
        if (err instanceof PermissionNotFoundError) {
          return { status: 404, body: { error: "permission_not_found", message: err.message } };
        }
        throw err;
      }
    }

    if (method === "GET" && pathname === "/api/terminals") {
      const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
      return { status: 200, body: { terminals: ptyManager.list(workspaceId) } };
    }

    if (method === "POST" && pathname === "/api/terminals") {
      const body = await readBody();
      const parsed = CreateTerminalRequestSchema.safeParse(body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_terminal_request",
            message: parsed.error.issues[0]?.message ?? "Invalid terminal request",
          },
        };
      }
      const workspace = sessionImportService.getWorkspace(parsed.data.workspaceId);
      if (!workspace) {
        return { status: 404, body: { error: "workspace_not_found" } };
      }
      const { sessionId } = parsed.data;
      if (sessionId) {
        const chat = chatRuntime.peekSession(sessionId);
        if (!chat || chat.workspaceId !== workspace.id || chat.newWorktreeOnSend ||
            workspace.archivedAt || chatRuntime.isArchived(sessionId)) {
          return { status: 409, body: { error: "terminal_chat_unavailable" } };
        }
      }
      try {
        const terminal = ptyManager.create({
          sessionId,
          workspaceId: workspace.id,
          cwd: workspace.cwd,
          cols: parsed.data.cols,
          rows: parsed.data.rows,
        });
        return { status: 201, body: { terminal } };
      } catch (err) {
        return {
          status: 400,
          body: {
            error: "terminal_spawn_failed",
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    const termDeleteMatch = /^\/api\/terminals\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && termDeleteMatch) {
      const terminalId = safeDecodePathParam(termDeleteMatch[1]!);
      const killed = ptyManager.kill(terminalId);
      if (!killed) {
        return { status: 404, body: { error: "terminal_not_found" } };
      }
      return { status: 200, body: { deleted: true } };
    }

    return null;
  };

  /** A phone's own notifications. Each phone only ever reads and changes its own. */
  const handlePhoneRpc = async (
    deviceId: string,
    method: string,
    pathname: string,
    body: unknown,
  ): Promise<{ status: number; body: unknown }> => {
    const invalid = { status: 400, body: { error: "bad_request", message: "Invalid request" } };
    const answer = (preferences: PhoneNotificationPreferences) => ({
      status: 200,
      body: { preferences },
    });
    if (pathname === "/api/push/test" && method === "POST") {
      return { status: 200, body: await phones.sendTest(deviceId) };
    }
    if (pathname === "/api/push/open" && method === "POST") {
      const { id, tapId } = (body ?? {}) as { id?: unknown; tapId?: unknown };
      if (typeof id !== "string" || !id || typeof tapId !== "string" || !tapId || tapId.length > 64) {
        return invalid;
      }
      return { status: 200, body: { opened: phones.open(deviceId, id, tapId) } };
    }
    if (pathname !== "/api/push") return { status: 404, body: { error: "not_found" } };
    if (method === "GET") {
      const preferences = phones.preferences(deviceId);
      return { status: 200, body: { preferences, activeIds: phones.activeIds(deviceId) } };
    }
    if (method === "DELETE") return answer(await phones.unregister(deviceId));
    if (method === "PUT") {
      const parsed = PushRegistrationSchema.safeParse(body);
      return parsed.success ? answer(await phones.register(deviceId, parsed.data)) : invalid;
    }
    if (method === "PATCH") {
      const parsed = PushPreferencesPatchSchema.safeParse(body);
      return parsed.success ? answer(await phones.setPreferences(deviceId, parsed.data)) : invalid;
    }
    return { status: 405, body: { error: "method_not_allowed" } };
  };

  const cliUpdates = new CliUpdates(
    () => providerRegistry.cliAgents(),
    agent => inspectCli(agent, config, options.baseEnv),
    id => providerRegistry.invalidateCache(id),
  );

  const agentCatalog = async (method: string, body: unknown) => {
    if (method === "POST") {
      const result = customAgents.changeCatalog(body, providerRegistry);
      if (result.status !== 200)
        return { status: result.status, body: { error: "invalid_catalog_change", message: result.message } };
      if (!result.agent.enabled) await chatRuntime.stopProvider(result.agent.id);
    } else if (method !== "GET") {
      return { status: 405, body: { error: "method_not_allowed" } };
    }
    return { status: 200, body: { agents: await customAgents.catalog(providerRegistry) } };
  };

  const handleRemoteRpc = async (
    deviceId: string,
    method: string,
    rawPath: string,
    body: unknown,
  ): Promise<{ status: number; body: unknown }> => {
    const url = new URL(rawPath, "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/api/cli-updates" || pathname.startsWith("/api/cli-updates/")) {
      if (!pairingStore.hasDevice(deviceId)) return { status: 403, body: { error: "forbidden" } };
      return cliUpdates.request(method, url, body);
    }

    if (pathname === "/api/agent-catalog") {
      if (!pairingStore.hasDevice(deviceId)) return { status: 403, body: { error: "forbidden" } };
      return agentCatalog(method, body);
    }

    // Config, secrets, agent profiles, provider accounts, and relay/pairing admin stay on the Mac.
    if (
      pathname === "/api/custom-agents" ||
      pathname === "/api/config" ||
      pathname.startsWith("/api/config/") ||
      pathname === "/api/profiles" ||
      pathname.startsWith("/api/profiles/") ||
      pathname.startsWith("/api/accounts") ||
      pathname.startsWith("/api/pairing") ||
      pathname.startsWith("/api/relay") ||
      pathname === "/api/login-item" ||
      pathname.startsWith("/api/notifications")
    ) {
      return {
        status: 403,
        body: {
          error: "local_only",
          message: "Daemon configuration, API keys, profiles, accounts, and pairing controls are restricted to the local Mac",
        },
      };
    }

    if (pathname === "/api/push" || pathname.startsWith("/api/push/")) {
      return handlePhoneRpc(deviceId, method, pathname, body);
    }

    if (method === "GET" && pathname === "/healthz") {
      return {
        status: 200,
        body: {
          ok: true,
          service: "gomsoon-daemon",
          protocolVersion: PROTOCOL_VERSION,
        },
      };
    }

    if (method === "GET" && pathname === "/api/sidebar") {
      return { status: 200, body: sidebarState };
    }

    if (method === "PATCH" && pathname === "/api/sidebar") {
      const parsed = SidebarStatePatchSchema.safeParse(body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_sidebar_patch",
            message: parsed.error.issues[0]?.message ?? "Invalid sidebar state patch",
          },
        };
      }
      const updated = await updateSidebarState(parsed.data);
      return { status: 200, body: updated };
    }

    if (method === "GET" && (pathname === "/api/usage" || pathname === "/api/usage/account")) {
      return { status: 200, body: await usage.snapshot(usageRefresh(url), true) };
    }

    if (method === "GET" && pathname === "/api/providers") {
      const providers = await providerRegistry.discoverAll({
        refresh: parseRefreshParam(url),
      });
      return { status: 200, body: { providers } };
    }

    if (method === "POST" && pathname === "/api/providers/refresh") {
      const providers = await providerRegistry.discoverAll({ refresh: true });
      return { status: 200, body: { providers } };
    }

    const providerModelsMatch = /^\/api\/providers\/([^/]+)\/models$/.exec(pathname);
    if (method === "GET" && providerModelsMatch) {
      const decodedProvider = safeDecodePathParam(providerModelsMatch[1]!);
      const parsedId = ChatSessionProviderSchema.safeParse(decodedProvider);
      if (!parsedId.success || !providerRegistry.has(parsedId.data)) {
        return { status: 404, body: { error: "provider_not_found" } };
      }
      const snapshot = await providerRegistry.discoverProvider(parsedId.data, {
        refresh: parseRefreshParam(url),
      });
      return { status: 200, body: snapshot };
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
          return {
            status: 400,
            body: { error: "bad_request", message: "Query parameter 'limit' must be a positive integer" },
          };
        }
        limit = parsedLimit;
      }
      const listing = await sessionImportService.listNativeSessions({
        providers,
        cwd,
        query,
        limit,
      });
      return { status: 200, body: listing };
    }

    if (method === "POST" && pathname === "/api/sessions/import-all") {
      const parsed = ImportAllActiveSessionsRequestSchema.safeParse(body ?? {});
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_import_request",
            message: parsed.error.issues[0]?.message ?? "Invalid bulk import request",
          },
        };
      }
      const result = await sessionImportService.importAllActiveSessions(parsed.data);
      return { status: 200, body: result };
    }

    if (method === "POST" && pathname === "/api/sessions/import") {
      const parsed = ImportSessionRequestSchema.safeParse(body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_import_request",
            message: parsed.error.issues[0]?.message ?? "Invalid session import request",
          },
        };
      }
      try {
        const result = await sessionImportService.importSingleSession(parsed.data);
        return { status: 201, body: result };
      } catch (err) {
        if (err instanceof SessionAlreadyImportedError) {
          return { status: 409, body: { error: "already_imported", message: err.message } };
        }
        if (err instanceof SessionNotFoundError) {
          return { status: 404, body: { error: "session_not_found", message: err.message } };
        }
        if (err instanceof WorkspaceMismatchError) {
          return { status: 400, body: { error: "workspace_mismatch", message: err.message } };
        }
        if (err instanceof ProviderScanError) {
          return { status: 502, body: { error: "provider_scan_failed", message: err.message } };
        }
        throw err;
      }
    }

    if (method === "GET" && pathname === "/api/sessions/imported") {
      const includeArchived =
        url.searchParams.get("includeArchived") === "1" ||
        url.searchParams.get("includeArchived") === "true";
      return {
        status: 200,
        body: {
          sessions: toRemoteImportedSessions(
            sessionImportService.listImportedSessions({ includeArchived }),
          ),
        },
      };
    }

    const transcriptMatch = /^\/api\/sessions\/([^/]+)\/transcript$/.exec(pathname);
    if (method === "GET" && transcriptMatch) {
      const sessionId = safeDecodePathParam(transcriptMatch[1]!);
      const transcript = await sessionImportService.getTranscript(sessionId);
      if (!transcript) {
        return { status: 404, body: { error: "transcript_not_found" } };
      }
      return { status: 200, body: transcript };
    }

    const archiveMatch = /^\/api\/sessions\/([^/]+)\/(archive|unarchive)$/.exec(pathname);
    if (method === "POST" && archiveMatch) {
      const sessionId = safeDecodePathParam(archiveMatch[1]!);
      const action = archiveMatch[2];
      // Only imported sessions can be archived, so check before cancelling anything.
      const isImported = sessionImportService
        .listImportedSessions({ includeArchived: true })
        .some((s) => s.id === sessionId);
      if (!isImported) {
        return { status: 404, body: { error: "session_not_found" } };
      }
      refuseSharedChat(sessionId);
      const updated = await agentTools.setImportedArchived(sessionId, action === "archive");
      if (!updated) {
        return { status: 404, body: { error: "session_not_found" } };
      }
      return { status: 200, body: { session: updated } };
    }

    if (method === "GET" && pathname === "/api/sessions/page") {
      const from = RemoteSessionCursorSchema.safeParse({
        chats: Number(url.searchParams.get("chats") ?? 0),
        imported: Number(url.searchParams.get("imported") ?? 0),
      });
      if (!from.success) {
        return { status: 400, body: { error: "bad_request", message: "Invalid list position" } };
      }
      return { status: 200, body: remoteSessionPageFrom(from.data) };
    }

    const olderMatch = /^\/api\/chat\/sessions\/([^/]+)\/older-messages$/.exec(pathname);
    if (method === "GET" && olderMatch) {
      const session = await chatRuntime.getSession(safeDecodePathParam(olderMatch[1]!));
      const older =
        session &&
        olderRemoteMessages(session, {
          id: url.searchParams.get("before") ?? "",
          textChars: Number(url.searchParams.get("textChars")) || 0,
          toolCalls: Number(url.searchParams.get("toolCalls")) || 0,
        });
      if (!older) {
        return {
          status: 404,
          body: { error: "message_not_found", message: "That part of the chat is gone" },
        };
      }
      return { status: 200, body: older };
    }

    const agentResponse = await handleAgentApi(
      method,
      url,
      async (bodyOptions) => {
        if (body === undefined && !bodyOptions?.allowEmpty) {
          throw new HttpRequestError(400, "Empty JSON request body", "empty_body");
        }
        return body ?? {};
      },
      { maxDiffPatchBytes: REMOTE_DIFF_PATCH_BYTES, viewSession: toRemoteSession },
    );
    if (agentResponse) return agentResponse;

    return { status: 404, body: { error: "not_found" } };
  };

  const remoteSessionPageFrom = (from?: RemoteSessionCursor) =>
    remoteSessionPage(
      chatRuntime.listSidebarSummaries(),
      sessionImportService.listImportedSessions({ includeArchived: true }),
      from,
    );

  // Accounts and paired devices are left out on purpose; see remote-view.ts for session state.
  const buildRemoteHelloPayload = (pagedSessions: boolean) => {
    const importedSessions = sessionImportService.listImportedSessions({ includeArchived: true });
    const { next, ...page } = pagedSessions
      ? remoteSessionPageFrom()
      : {
          next: undefined,
          importedSessions: toRemoteImportedSessions(importedSessions),
          chatSessions: toRemoteChatSummaries(chatRuntime.listSidebarSummaries(), importedSessions),
        };
    return {
      type: "hello" as const,
      daemonBootId,
      protocolVersion: PROTOCOL_VERSION,
      sidebarState,
      workspaces: sessionImportService.listWorkspaces(),
      ...page,
      /** Where the rest of the list starts, for a device that reads it page by page. */
      nextSessions: next,
      terminals: ptyManager.list(),
    };
  };

  const attachRemoteSecureChannel = (channel: SecureChannel) => {
    let authenticatedDeviceId: string | null = null;
    let authInFlight = false;
    const authTimer = setTimeout(() => {
      if (!authenticatedDeviceId && channel.isOpen()) {
        channel.close(1008, "auth_timeout");
      }
    }, 10_000);
    authTimer.unref?.();

    const sendFrame = (payload: Record<string, unknown>) => {
      if (!channel.isOpen()) return;
      const serialized = JSON.stringify(payload);
      if (channel.outboundWireByteLength(serialized) > MAX_RELAY_WIRE_BYTES) {
        if (payload["type"] === "rpc_response" && typeof payload["id"] === "string") {
          const fallback = JSON.stringify({
            type: "rpc_response",
            id: payload["id"],
            status: 413,
            body: {
              error: "payload_too_large",
              message: "Response exceeds the encrypted relay frame size limit",
            },
          });
          void channel.send(fallback).catch(() => {});
        }
        return;
      }
      void channel.send(serialized).catch(() => {
        // channel already closing
      });
    };

    let terminals: TerminalStreams | null = null;

    const acceptDevice = (deviceId: string, pagedSessions = false, chatPatches = false) => {
      if (chatPatches) frames.set(channel, new ChatFrameWriter());
      clearTimeout(authTimer);
      authenticatedDeviceId = deviceId;
      authenticatedRemoteChannels.set(channel, { deviceId, pagedSessions });
      terminals = new TerminalStreams(ptyManager, sendFrame, {
        client: `device:${deviceId}`,
        windowChars: REMOTE_TERMINAL_WINDOW_CHARS,
        graceMs: REMOTE_SIZE_GRACE_MS,
      });
    };

    channel.onClose(() => {
      clearTimeout(authTimer);
      notifications.removeClient(channel);
      terminals?.dispose();
      authenticatedRemoteChannels.delete(channel);
    });

    channel.onMessage((raw) => {
      if (typeof raw !== "string") {
        channel.close(1008, "expected_json_text_frame");
        return;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw) as unknown;
      } catch {
        channel.close(1008, "invalid_json");
        return;
      }
      const parsedFrame = RemoteClientFrameSchema.safeParse(parsedJson);
      if (!parsedFrame.success) {
        if (!authenticatedDeviceId) {
          sendFrame({
            type: "auth_error",
            code: "bad_request",
            message: "Invalid authentication frame",
          });
          channel.close(1008, "invalid_auth_frame");
        }
        return;
      }

      const frame = parsedFrame.data;
      if (!authenticatedDeviceId) {
        if (authInFlight) {
          return;
        }
        if (frame.type !== "pair_redeem" && frame.type !== "device_auth") {
          sendFrame({
            type: "auth_error",
            code: "invalid_token",
            message: "Authenticate before sending requests",
          });
          channel.close(1008, "unauthenticated");
          return;
        }

        if (frame.type === "pair_redeem") {
          authInFlight = true;
          void pairingStore
            .redeemInvite(frame.inviteToken, frame.deviceName)
            .then((result) => {
              authInFlight = false;
              if (!channel.isOpen()) return;
              if (!result.ok) {
                sendFrame({
                  type: "auth_error",
                  code: result.code,
                  message:
                    result.code === "expired_invite"
                      ? "Pairing invite has expired"
                      : "Invalid or already used pairing invite",
                });
                channel.close(1008, result.code);
                return;
              }
              if (!pairingStore.hasDevice(result.device.id)) {
                channel.close(1008, "device_revoked");
                return;
              }
              acceptDevice(result.device.id, frame.pagedSessions, frame.chatPatches);
              sendFrame({
                type: "auth_ok",
                device: result.device,
                deviceToken: result.deviceToken,
                daemonInfo: {
                  hostName: daemonHostName,
                  protocolVersion: PROTOCOL_VERSION,
                  keyFingerprint: daemonKeyPairBundle.keyFingerprint,
                },
              });
              sendFrame(buildRemoteHelloPayload(frame.pagedSessions === true));
              broadcastPairedDevices(pairingStore.listDevices());
            })
            .catch(() => {
              authInFlight = false;
              if (channel.isOpen()) {
                channel.close(1011, "pairing_error");
              }
            });
          return;
        }

        if (frame.type === "device_auth") {
          authInFlight = true;
          void pairingStore
            .verifyDeviceToken(frame.deviceToken)
            .then((device) => {
              authInFlight = false;
              if (!channel.isOpen()) return;
              if (!device || !pairingStore.hasDevice(device.id)) {
                sendFrame({
                  type: "auth_error",
                  code: "invalid_token",
                  message: "Device token is invalid or revoked",
                });
                channel.close(1008, "invalid_token");
                return;
              }
              acceptDevice(device.id, frame.pagedSessions, frame.chatPatches);
              sendFrame({
                type: "auth_ok",
                device,
                daemonInfo: {
                  hostName: daemonHostName,
                  protocolVersion: PROTOCOL_VERSION,
                  keyFingerprint: daemonKeyPairBundle.keyFingerprint,
                },
              });
              sendFrame(buildRemoteHelloPayload(frame.pagedSessions === true));
              broadcastPairedDevices(pairingStore.listDevices());
            })
            .catch(() => {
              authInFlight = false;
              if (channel.isOpen()) {
                channel.close(1011, "auth_error");
              }
            });
          return;
        }
        return;
      }

      if (frame.type === "pair_redeem" || frame.type === "device_auth") return;
      if (frame.type === "client_presence") {
        notifications.setPresence(channel, frame.chatId, authenticatedDeviceId);
        if (frame.chatId) void chatRuntime.markResultSeen(frame.chatId);
        return;
      }
      if (frame.type !== "rpc_request") {
        terminals?.handle(frame);
        return;
      }

      void handleRemoteRpc(authenticatedDeviceId, frame.method, frame.path, frame.body)
        .then((res) => {
          sendFrame({
            type: "rpc_response",
            id: frame.id,
            status: res.status,
            body: res.body,
          });
        })
        .catch((err: unknown) => {
          if (err instanceof ChatProviderUnavailableError || err instanceof ChatSettingsHeldError) {
            sendFrame({ type: "rpc_response", id: frame.id, status: 409, body: providerError(err) });
            return;
          }
          if (err instanceof ChatSharedError) {
            sendFrame({ type: "rpc_response", id: frame.id, status: 409, body: sharedProject(err) });
            return;
          }
          if (err instanceof HttpRequestError) {
            sendFrame({
              type: "rpc_response",
              id: frame.id,
              status: err.statusCode,
              body: { error: "bad_request", message: err.message },
            });
            return;
          }
          sendFrame({
            type: "rpc_response",
            id: frame.id,
            status: 500,
            body: { error: "internal_error" },
          });
        });
    });
  };

  let relayMutationQueue: Promise<void> = Promise.resolve();
  const enqueueRelayMutation = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = relayMutationQueue.then(fn, fn);
    relayMutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const syncRelayRuntimeUnlocked = async (): Promise<void> => {
    // A config write still queued during shutdown must not bring the relay back up.
    if (closing) return;
    // A Mac with no paired device and no open pairing offer stays off the relay.
    const wanted = pairingStore.listDevices().length > 0 || pairingStore.invitesExpireAtMs() > 0;
    const nextRelayUrl = wanted ? relayUrlInUse() : undefined;
    let normalizedNext: string | undefined;
    if (nextRelayUrl) {
      try {
        normalizedNext = normalizeRelayWebSocketBaseUrl(nextRelayUrl);
        relayInitError = null;
      } catch (err) {
        relayInitError = err instanceof Error ? err.message : "Invalid relay URL";
        if (relayController) {
          const prev = relayController;
          relayController = null;
          activeRelayUrl = undefined;
          await prev.stop();
        }
        broadcastRelayStatus(getRelayStatus());
        return;
      }
    } else {
      relayInitError = null;
    }
    if (normalizedNext === activeRelayUrl && (normalizedNext ? relayController !== null : relayController === null)) {
      // With the relay off, a new address or route still has to reach open windows.
      if (!relayController) broadcastRelayStatus(getRelayStatus());
      return;
    }
    const prev = relayController;
    relayController = null;
    activeRelayUrl = normalizedNext;
    if (prev) {
      await prev.stop();
    }
    if (normalizedNext) {
      relayController = startDaemonRelayTransport({
        relayUrl: normalizedNext,
        routeId: relayRouteIdentity.routeId,
        routeSecret: relayRouteIdentity.routeSecret,
        daemonKeyPair: daemonKeyPairBundle.keyPair,
        daemonPublicKeyB64: daemonKeyPairBundle.publicKeyB64,
        keyFingerprint: daemonKeyPairBundle.keyFingerprint,
        onClientChannel: (channel) => {
          attachRemoteSecureChannel(channel);
        },
        onStatusChange: (snapshot) => {
          broadcastRelayStatus(snapshot);
        },
      });
    } else {
      broadcastRelayStatus(getRelayStatus());
    }
  };

  const syncRelayRuntime = (): Promise<void> => enqueueRelayMutation(syncRelayRuntimeUnlocked);

  const reconnectRelayNow = (): void => {
    relayController?.reconnectNow();
  };

  // Nothing is sent to a phone that is not paired, and what is left of it goes at the next start.
  const warnPhonesNotForgotten = () =>
    console.warn("[gomsoon] a revoked phone's notification settings could not be removed");

  const rotateRelayRouteNow = (): Promise<RelayStatusSnapshot> =>
    enqueueRelayMutation(async () => {
      // Stop active relay and disconnect all remote sessions FIRST so any later I/O error fails closed (no split-brain)
      const prev = relayController;
      relayController = null;
      activeRelayUrl = undefined;
      for (const channel of authenticatedRemoteChannels.keys()) {
        channel.close(1008, "route_rotated");
      }
      authenticatedRemoteChannels.clear();
      if (prev) {
        await prev.stop();
      }

      try {
        const nextIdentity = await rotateRelayRoute(homeDir);
        relayRouteIdentity = nextIdentity;
        await pairingStore.revokeAllDevices();
        void phones.forgetAll().catch(warnPhonesNotForgotten);
        broadcastPairedDevices(pairingStore.listDevices());
      } catch (err) {
        relayInitError = err instanceof Error ? err.message : "Failed to rotate relay route";
        broadcastRelayStatus(getRelayStatus());
        throw err;
      }

      await syncRelayRuntimeUnlocked();
      return getRelayStatus();
    });

  const createPairingOffer = (
    offerOptions: { rotate?: boolean; ttlMs?: number } = {},
  ): PairingOfferResponse => {
    const normalizedRelayUrl = normalizeRelayWebSocketBaseUrl(relayUrlInUse());
    const invite = pairingStore.createInvite({
      rotate: offerOptions.rotate ?? true,
      ttlMs: offerOptions.ttlMs,
    });
    void syncRelayRuntime();
    clearTimeout(inviteExpiryTimer);
    inviteExpiryTimer = setTimeout(
      () => void syncRelayRuntime(),
      pairingStore.invitesExpireAtMs() - Date.now() + 100,
    );
    inviteExpiryTimer.unref();
    const offer = {
      v: 1 as const,
      relayUrl: normalizedRelayUrl,
      routeId: relayRouteIdentity.routeId,
      daemonPublicKey: daemonKeyPairBundle.publicKeyB64,
      hostName: daemonHostName,
      inviteToken: invite.token,
      expiresAt: invite.expiresAt,
    };
    return {
      offer,
      uri: encodePairingUri(offer),
      keyFingerprint: daemonKeyPairBundle.keyFingerprint,
      relayStatus: getRelayStatus(),
    };
  };

  const revokePairedDevice = async (deviceId: string): Promise<boolean> => {
    if (!pairingStore.hasDevice(deviceId)) return false;
    const closeMatchingChannels = () => {
      for (const [channel, meta] of authenticatedRemoteChannels.entries()) {
        if (meta.deviceId === deviceId) {
          authenticatedRemoteChannels.delete(channel);
          channel.close(1008, "device_revoked");
        }
      }
    };
    closeMatchingChannels();
    const revoked = await pairingStore.revokeDevice(deviceId);
    closeMatchingChannels();
    if (!revoked) return false;
    void phones.forget(deviceId).catch(warnPhonesNotForgotten);
    broadcastPairedDevices(pairingStore.listDevices());
    await syncRelayRuntime();
    return true;
  };

  const accountManager = await AccountManager.create({
    homeDir,
    getConfig: () => config,
    baseEnv: options.baseEnv,
    roots: options.accountRoots,
    autoDiscoverOnStart: options.autoDiscoverDefaultAccounts,
    onAccountsChanged: (accounts) => {
      providerRegistry.invalidateCache("antigravity");
      broadcast({ type: "accounts_updated", accounts });
    },
    onAuthSessionChanged: (session) => {
      broadcast({ type: "account_auth_updated", session });
    },
  });

  const buildAccountLaunch = async (
    provider: ProviderId,
    accountId: string,
    launchOptions?: Omit<BuildProviderLaunchOptions, "config" | "account">,
  ): Promise<ProviderLaunchSpec> => {
    const accountOverride = await accountManager.prepareLaunchOverride(provider, accountId);
    return providerRegistry.buildLaunchSpec(provider, {
      ...launchOptions,
      account: accountOverride,
    });
  };

  const usage = new UsageService(homeDir, () =>
    Object.values(accountManager.getState().providers).flatMap(pool =>
      config.providers?.[pool.provider]?.enabled === false ? [] : pool.accounts),
    async (account, signal) => probeUsage(await buildAccountLaunch(account.provider, account.id), signal),
    async (account, next) => {
      const current = accountManager.getAccount(account.provider, account.id);
      if (!current || current.updatedAt !== account.updatedAt || current.status !== account.status) {
        return;
      }
      if (account.provider === "codex" && account.status === "cooldown" && next.status === "ready") {
        await accountManager.resetCooldown(account.provider, account.id, account);
        return;
      }
      const activeCooldown =
        next.status === "ready" &&
        current.cooldownUntil !== null &&
        Date.parse(current.cooldownUntil) > Date.now();
      await accountManager.setAccountRuntimeStatus(account.provider, account.id, {
        status: activeCooldown ? "cooldown" : next.status,
        lastError: next.error,
        ...(next.status === "ready" && !activeCooldown ? { cooldownUntil: null } : {}),
      });
    },
  );
  await usage.restore();

  const ptyManager = new PtyTerminalManager({
    isRemoving: removing.has,
    onListChanged: (terminals) => {
      broadcastEverywhere({
        type: "terminals_updated",
        terminals,
      });
    },
  });

  // `server` and `mcpServer` are declared below; the URL is only asked for while a turn starts.
  let mcpServer: ReturnType<typeof createServer> | undefined;
  const agentTools = new AgentToolsService({
    homeDir,
    getConfig: () => config,
    workspaces: sessionImportService,
    providers: providerRegistry,
    terminals: ptyManager,
    sharing,
    serverVersion: "0.1.0",
    getUrl: () => agentToolsUrl(server.address()),
    getSandboxedUrl: () => agentToolsUrl(mcpServer?.address() ?? null),
  });

  // Made after the runtime, which reports to it.
  let worktrees: WorktreeService | undefined;
  let schedules: ReturnType<typeof createSchedules> | undefined;
  let plugins: ReturnType<typeof createPlugins> | undefined;
  const notifications = new NotificationCenter({
    channels: options.notificationSender
      ? [preferredChannel(options.notificationSender, () => config.notifications)]
      : [],
    phones,
    userIsHere: options.userIsHere,
    // Only ever asked about a chat once the runtime below exists.
    chat: (sessionId) => chatRuntime.peekSession(sessionId),
    isRunChat: (sessionId) => schedules?.service.isRunChat(sessionId) ?? false,
    isAwaiting: (sessionId) => agentTools.isAwaiting(sessionId),
  });
  agentTools.registry.register(notifyUserTool(notifications));
  agentTools.registry.register({
    name: "get_usage",
    access: "read",
    description: "Read provider subscription limits before assigning work. Remaining is a percentage. Times are epoch milliseconds. Stale readings may be out of date.",
    inputSchema: { type: "object", properties: {} },
    handler: (_, context) => {
      const caller = chatRuntime.peekSession(context.callerSessionId);
      if (!caller || sharing.shared(caller.cwd)) throw new Error("Usage is available only to personal chats");
      return usage.snapshot(false, true, true);
    },
  });

  const chatRuntime = await ChatRuntimeManager.create({
    providerRegistry,
    onUsage: (provider, id, info) => usage.observe(provider, id, info),
    agentTools,
    pluginHooks: {
      beforePromptSend: (ctx) =>
        plugins ? plugins.manager.runBeforePromptSend(ctx) : Promise.resolve({ blocked: false, prompt: ctx.prompt }),
      beforePermissionPrompt: (ctx) =>
        plugins ? plugins.manager.runBeforePermissionPrompt(ctx) : Promise.resolve({ denied: false, notes: [] }),
      hasToolDisplayHooks: () => plugins?.manager.hasInterceptHook("beforeToolDisplay") ?? false,
      beforeToolDisplay: (ctx) =>
        plugins ? plugins.manager.runBeforeToolDisplay(ctx) : Promise.resolve({ summary: ctx.toolCall.summary }),
    },
    isOnScreen: id => notifications.onScreen(id),
    homeDir,
    getConfig: () => config,
    baseEnv: options.baseEnv,
    accountManager,
    turnRouterOptions: {
      getWeeklyWindows: (provider) => usage.readWindowsForRouting(provider),
      ...(options.turnRouterOptions ?? {}),
    },
    supportsSpeed: providerRegistry.supportsSpeed.bind(providerRegistry),
    modelsWithout: (provider, account, model) => providerRegistry.modelsWithout(provider, account, model),
    createChatWorktree: async (workspaceId) => {
      const service = worktrees!;
      const { cwd } = service.workspace(workspaceId);
      const made = await service.create(cwd, { branch: { kind: "new" } });
      if (!made.created) throw new Error("Expected a new worktree");
      return made.workspace;
    },
    generateNames,
    prepareBranchNaming: (workspaceId) => worktrees!.prepareBranchNaming(workspaceId),
    resolveWorkspace: (workspaceId) => sessionImportService.getWorkspace(workspaceId),
    getBlockedLocalPorts: () => {
      const addr = server.address();
      return addr && typeof addr === "object" ? [addr.port] : [];
    },
    isRemoving: removing.has,
    sharing,
    hideImport: id => sessionImportService.hideImport(id),
    folderInUse: path =>
      sessionImportService.protectsFolder(other => overlapsFolder(path, other)) ||
      removing.hasToolIn(path) ||
      ptyManager.list().some(t => t.status === "running" && overlapsFolder(path, t.cwd)),
    moveToTrash: path => {
      // -s makes the macOS utility fail if it could not move the folder.
      // Never emulate Trash by deleting files.
      if (process.platform !== "darwin") throw new Error("Trash unavailable");
      execFileSync("/usr/bin/trash", ["-s", path], { stdio: "ignore" });
    },
    resolveImportedSession: (sessionId) =>
      sessionImportService
        .listImportedSessions({ includeArchived: true })
        .find((s) => s.id === sessionId) ?? null,
    loadImportedTranscript: (sessionId) => sessionImportService.getTranscript(sessionId),
    onEvent: (event) => {
      if (event.type === "chat_session_updated" && event.session.archivedAt) {
        ptyManager.closeChat(event.session.sessionId);
      }
      if (event.type === "chat_turn_finished") sharing.finished(event.sessionId);
      agentTools.onChatEvent(event);
      worktrees?.onChatEvent(event);
      schedules?.onChatEvent(event);
      notifications.onChatEvent(event);
      plugins?.onChatEvent(event);
      broadcast(event);
      if (authenticatedRemoteChannels.size === 0) return;
      const remoteEvent = toRemoteChatEvent(event);
      if (remoteEvent) broadcastRemote(remoteEvent);
    },
  });

  worktrees = new WorktreeService({
    homeDir,
    workspaces: sessionImportService,
    chat: chatRuntime,
    isAwaiting: (sessionId) => agentTools.isAwaiting(sessionId),
    stopWaiting: (sessionId) => agentTools.stopWaiting(sessionId),
    restoreChat: async (id) => {
      refuseSharedChat(id);
      const chat = chatRuntime.peekSession(id);
      if (chat && !chat.importedAt) {
        await chatRuntime.unarchiveSession(id);
      } else {
        await agentTools.setImportedArchived(id, false);
      }
    },
    // An imported chat that was never opened is only known to the importer.
    archiveChat: async (sessionId) => {
      if (chatRuntime.peekSession(sessionId)) await agentTools.archiveChat(sessionId);
      else await agentTools.setImportedArchived(sessionId, true);
    },
    terminals: ptyManager,
    removing,
    refusesSetup: sharing.blocksSetup,
    team: sharing.trees,
  });
  await agentTools.attach(chatRuntime, worktrees);
  const transferChat = handoffs(chatRuntime, () => providerRegistry.discoverAll({}),
    id => {
      const session = chatRuntime.peekSession(id);
      if (!session) return "Chat not found.";
      if (sharing.blocks(session.cwd)) return "Handoff is not available in shared projects.";
      if (schedules?.service.isRunChat(id)) return "Wait for the scheduled run to finish before handing off.";
      if (agentTools.isAwaiting(id)) return "Wait for child agents to finish before handing off.";
      if (agentTools.isWatched(id)) return "Another chat is still waiting for this chat to finish.";
      return null;
    }, (id, revision) => agentTools.archiveChat(id, revision));
  const sidebarArchive = new SidebarArchive(sessionImportService, chatRuntime, agentTools, worktrees, ptyManager, removing, refuseSharedChat);
  sidebarArchive.resume();
  worktrees.onBranchesChanged(() => { void sidebarArchive.pruneMissingWorktrees(); });
  schedules = createSchedules({
    providerSource: id => providerRegistry.source(id),
    homeDir,
    chat: chatRuntime,
    workspaces: sessionImportService,
    getConfig: () => config,
    isShared: sharing.blocks,
    agentTools,
    onChange: () => broadcastEverywhere({ type: "schedules_updated" }),
    onRunFinished: (schedule, run) => {
      notifications.onRunFinished(schedule, run);
      plugins?.onRunFinished(schedule, run);
    },
    timing: options.scheduleTiming,
  });
  plugins = createPlugins({
    beginTool: (folder) => removing.beginTool(folder),
    homeDir,
    appVersion: options.appVersion ?? daemonVersion(),
    env: options.baseEnv ?? process.env,
    registry: agentTools.registry,
    chat: chatRuntime,
    workspaces: sessionImportService,
    providers: providerRegistry,
    notifications,
    getConfig: () => config,
    broadcast: broadcastEverywhere,
    timing: options.pluginTiming,
  });

  const updateSidebarState = (nextPatch: SidebarStatePatch): Promise<SidebarState> => {
    const parsedPatch = SidebarStatePatchSchema.parse(nextPatch);
    return enqueue(async () => {
      const nextState = SidebarStateSchema.parse(
        mergeSidebarStatePatch(sidebarState, parsedPatch),
      );
      await writeJsonAtomic(sidebarPath, nextState);
      sidebarState = nextState;
      broadcastEverywhere({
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
      if (patch.resumeOnStartup !== undefined) nextDiskConfig["resumeOnStartup"] = patch.resumeOnStartup;
      if (patch.catalogRefreshTimeoutMs !== undefined) {
        nextDiskConfig["catalogRefreshTimeoutMs"] = patch.catalogRefreshTimeoutMs;
      }
      if (patch.agentTools !== undefined) nextDiskConfig["agentTools"] = patch.agentTools;
      if (patch.notifications !== undefined) {
        nextDiskConfig["notifications"] = { ...baseConfig.notifications, ...patch.notifications };
      }
      if (patch.safety !== undefined) {
        nextDiskConfig["safety"] = {
          permissionRules: patch.safety.permissionRules ?? baseConfig.safety.permissionRules,
          autoReview: {
            ...baseConfig.safety.autoReview,
            ...(patch.safety.autoReview ?? {}),
          },
          loopGuard: {
            ...baseConfig.safety.loopGuard,
            ...(patch.safety.loopGuard ?? {}),
          },
        };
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
        for (const providerId of CHAT_PROVIDER_IDS) {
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
      if (patch.agentTools !== undefined) delete runtimeConfigOverrides.agentTools;
      if (patch.notifications !== undefined) delete runtimeConfigOverrides.notifications;
      if (patch.resumeOnStartup !== undefined) delete runtimeConfigOverrides.resumeOnStartup;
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
      if (patch.agentTools !== undefined) {
        void agentTools.flush();
        // The list of plugins says whether agents are offered their tools.
        broadcastEverywhere({ type: "plugins_updated" });
      }
      if (patch.relayUrl !== undefined) {
        await syncRelayRuntime();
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

  const allowedOrigins = [
    ...(options.allowedOrigins ?? []),
    ...(process.env["GOMSOON_ALLOWED_ORIGINS"]
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean) ?? []),
  ];
  const resolvedStaticRoot = options.staticDir
    ? await realpath(resolve(options.staticDir)).catch(() => null)
    : null;

  const buildSidebarHello = () => ({
    type: "hello" as const,
    daemonBootId,
    protocolVersion: PROTOCOL_VERSION,
    sidebarState,
    catalog,
  });
  const buildHelloPayload = () => ({
    ...buildSidebarHello(),
    accounts: accountManager.getState(),
    onboardingSessions: accountManager.listOnboardingSessions(),
    workspaces: sessionImportService.listWorkspaces(),
    importedSessions: sessionImportService.listImportedSessions(),
    /** There can be thousands of archived ones, so the app reads them when it shows them. */
    archivedLeftOut: true,
    chatSessions: chatRuntime.listSidebarSummaries(),
    terminals: ptyManager.list(),
    pairedDevices: pairingStore.listDevices(),
  });

  let closing = false;
  let closePromise: Promise<void> | null = null;

  const handleHttpRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    if (closing) {
      sendJson(req, res, 503, { error: "shutting_down", message: "Daemon is shutting down" });
      return;
    }

    const method = req.method ?? "GET";
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendJson(req, res, 400, { error: "bad_request", message: "Invalid request URL" });
      return;
    }
    const pathname = url.pathname;
    const originOptions = { boundHost: config.host, allowedOrigins };

    // Agents on this computer only: no browser page (which sends an Origin) and no other host.
    if (pathname === "/mcp") {
      if (req.headers.origin !== undefined || !isLocalLoopbackAuthorized(req, originOptions)) {
        sendJson(req, res, 403, { error: "forbidden" });
        return;
      }
      await agentTools.handle(req, res);
      return;
    }

    const originHeader = req.headers.origin;
    if (!isDaemonOriginAllowed(originHeader, req.headers.host, originOptions)) {
      sendJson(
        req,
        res,
        403,
        { error: "forbidden_origin", message: "Cross-origin or untrusted host rejected" },
        originOptions,
      );
      return;
    }

    if (method === "OPTIONS") {
      sendNoContent(req, res, originOptions);
      return;
    }

    if (pathname.startsWith("/api/") && !isLocalLoopbackAuthorized(req, originOptions)) {
      sendJson(
        req,
        res,
        403,
        {
          error: "forbidden",
          message: "Daemon HTTP API is restricted to local loopback clients with a local Host/Origin",
        },
        originOptions,
      );
      return;
    }

    if (
      originHeader &&
      (method === "POST" || method === "PUT" || method === "DELETE" || method === "PATCH")
    ) {
      if (!isExactJsonContentType(req.headers["content-type"])) {
        sendJson(
          req,
          res,
          415,
          {
            error: "unsupported_media_type",
            message: "Browser mutations must send exact application/json content-type",
          },
          originOptions,
        );
        return;
      }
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

    if (pathname === "/api/cli-updates" || pathname.startsWith("/api/cli-updates/")) {
      if (method === "POST" && !isExactJsonContentType(req.headers["content-type"])) {
        sendJson(req, res, 415, { error: "expected_json" });
        return;
      }
      const result = await cliUpdates.request(method, url, method === "POST" ? await readJsonBody(req) : undefined);
      sendJson(req, res, result.status, result.body);
      return;
    }

    if (pathname === "/api/agent-catalog") {
      if (method === "POST" && !isExactJsonContentType(req.headers["content-type"])) {
        sendJson(req, res, 415, { error: "expected_json" });
        return;
      }
      const result = await agentCatalog(method, method === "POST" ? await readJsonBody(req) : undefined);
      sendJson(req, res, result.status, result.body);
      return;
    }

    if (pathname === "/api/custom-agents" && (method === "GET" || method === "POST")) {
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
        sendJson(req, res, 403, { error: "local_only" });
        return;
      }
      if (method === "POST") {
        if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
          sendJson(req, res, 415, { error: "expected_json" });
          return;
        }
        const result = customAgents.save(await readJsonBody(req), providerRegistry);
        if (result.status !== 200) {
          sendJson(req, res, result.status, { error: "invalid_agent", message: result.message });
          return;
        }
        if (!result.agent.enabled) await chatRuntime.stopProvider(result.agent.id);
      }
      sendJson(req, res, 200, { agents: customAgents.list() });
      return;
    }

    if (method === "GET" && pathname === "/api/config") {
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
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
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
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
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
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

    if (method === "GET" && pathname === "/api/relay/status") {
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
        sendJson(req, res, 403, {
          error: "forbidden",
          message: "Relay status is restricted to local loopback clients",
        });
        return;
      }
      sendJson(req, res, 200, {
        status: getRelayStatus(),
        pairedDevices: pairingStore.listDevices(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/relay/reconnect") {
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
        sendJson(req, res, 403, {
          error: "forbidden",
          message: "Relay reconnect is restricted to local loopback clients",
        });
        return;
      }
      reconnectRelayNow();
      sendJson(req, res, 200, { status: getRelayStatus() });
      return;
    }

    if (method === "POST" && pathname === "/api/relay/rotate-route") {
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
        sendJson(req, res, 403, {
          error: "forbidden",
          message: "Rotating relay route is restricted to local loopback clients",
        });
        return;
      }
      const status = await rotateRelayRouteNow();
      sendJson(req, res, 200, {
        status,
        pairedDevices: pairingStore.listDevices(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/pairing/offer") {
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
        sendJson(req, res, 403, {
          error: "forbidden",
          message: "Creating pairing offers is restricted to local loopback clients",
        });
        return;
      }
      const body = (await readJsonBody(req, { allowEmpty: true })) as {
        rotate?: boolean;
        ttlMs?: number;
      };
      const offerRes = createPairingOffer({
        rotate: typeof body?.rotate === "boolean" ? body.rotate : true,
        ttlMs:
          typeof body?.ttlMs === "number" && Number.isFinite(body.ttlMs) && body.ttlMs > 0
            ? Math.min(body.ttlMs, 60 * 60_000)
            : undefined,
      });
      // Report the status after the relay connection this offer needs has started.
      await syncRelayRuntime();
      sendJson(req, res, 200, { ...offerRes, relayStatus: getRelayStatus() });
      return;
    }

    if (method === "GET" && pathname === "/api/pairing/devices") {
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
        sendJson(req, res, 403, {
          error: "forbidden",
          message: "Listing paired devices is restricted to local loopback clients",
        });
        return;
      }
      sendJson(req, res, 200, { devices: pairingStore.listDevices() });
      return;
    }

    const pairedDeviceMatch = /^\/api\/pairing\/devices\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && pairedDeviceMatch) {
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
        sendJson(req, res, 403, {
          error: "forbidden",
          message: "Revoking paired devices is restricted to local loopback clients",
        });
        return;
      }
      const deviceId = safeDecodePathParam(pairedDeviceMatch[1]!);
      const revoked = await revokePairedDevice(deviceId);
      if (!revoked) {
        sendJson(req, res, 404, { error: "device_not_found" });
        return;
      }
      sendJson(req, res, 200, { revoked: true });
      return;
    }

    if (method === "GET" && (pathname === "/api/usage" || pathname === "/api/usage/account")) {
      sendJson(req, res, 200, await usage.snapshot(usageRefresh(url)));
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
      const parsedId = ChatSessionProviderSchema.safeParse(decodedProvider);
      if (!parsedId.success || !providerRegistry.has(parsedId.data)) {
        sendJson(req, res, 404, { error: "provider_not_found" });
        return;
      }
      const snapshot = await providerRegistry.discoverProvider(parsedId.data, {
        refresh: parseRefreshParam(url),
      });
      sendJson(req, res, 200, snapshot);
      return;
    }

    const agentResponse = await handleAgentApi(method, url, (bodyOptions) =>
      readJsonBody(req, bodyOptions),
      { localOwner: isLocalLoopbackAuthorized(req, originOptions) },
    );
    if (agentResponse) {
      sendJson(req, res, agentResponse.status, agentResponse.body);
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
      refuseSharedChat(sessionId);
      const updated = await agentTools.setImportedArchived(sessionId, action === "archive");
      if (!updated) {
        sendJson(req, res, 404, { error: "session_not_found" });
        return;
      }
      sendJson(req, res, 200, { session: updated });
      return;
    }

    // Only for this Mac: it shows a notification here.
    if (method === "POST" && pathname === "/api/notifications/test") {
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
        sendJson(req, res, 403, { error: "forbidden", message: "Only this Mac can send a test" });
        return;
      }
      sendJson(req, res, 200, await notifications.sendTest());
      return;
    }

    if (method === "GET" && pathname === "/api/notifications/phones") {
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
        sendJson(req, res, 403, {
          error: "forbidden",
          message: "Phone notification controls are restricted to local loopback clients",
        });
        return;
      }
      sendJson(req, res, 200, {
        phones: pairingStore.listDevices().map((device) => ({
          deviceId: device.id,
          name: device.name,
          preferences: phones.preferences(device.id),
        })),
      });
      return;
    }

    const phoneNotificationsMatch = /^\/api\/notifications\/phones\/([^/]+)$/.exec(pathname);
    if (method === "PATCH" && phoneNotificationsMatch) {
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
        sendJson(req, res, 403, {
          error: "forbidden",
          message: "Phone notification controls are restricted to local loopback clients",
        });
        return;
      }
      const deviceId = safeDecodePathParam(phoneNotificationsMatch[1]!);
      if (!pairingStore.listDevices().some((device) => device.id === deviceId)) {
        sendJson(req, res, 404, { error: "device_not_found" });
        return;
      }
      const body = await readJsonBody(req);
      const parsed = PushPreferencesPatchSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(req, res, 400, { error: "bad_request", message: "Invalid request" });
        return;
      }
      const preferences = await phones.setPreferences(deviceId, parsed.data);
      sendJson(req, res, 200, { deviceId, preferences });
      return;
    }

    // Only for this Mac: it changes what macOS starts at login.
    if (pathname === "/api/login-item") {
      if (!isLocalLoopbackAuthorized(req, originOptions)) {
        sendJson(req, res, 403, { error: "forbidden", message: "Only this Mac can change this" });
        return;
      }
      if (method === "GET") {
        sendJson(req, res, 200, await loginItemStatus(options.loginItem));
        return;
      }
      if (method === "PUT") {
        const result = await setLoginItem(options.loginItem, await readJsonBody(req));
        sendJson(req, res, result.status, result.body);
        return;
      }
    }

    if (pathname.startsWith("/api/accounts") && !isLocalLoopbackAuthorized(req, originOptions)) {
      sendJson(req, res, 403, {
        error: "forbidden",
        message: "Managing provider accounts is restricted to local loopback clients",
      });
      return;
    }

    if (method === "GET" && pathname === "/api/accounts") {
      sendJson(req, res, 200, {
        accounts: accountManager.getState(),
        onboardingSessions: accountManager.listOnboardingSessions(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/accounts/discover") {
      const body = await readJsonBody(req, { allowEmpty: true });
      const parsed = DiscoverDefaultAccountsRequestSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(req, res, 400, {
          error: "invalid_discover_request",
          message: parsed.error.issues[0]?.message ?? "Invalid discover accounts request",
        });
        return;
      }
      const accounts = await accountManager.discoverDefaultAccounts(parsed.data.providers, {
        forceRelink: parsed.data.forceRelink,
      });
      sendJson(req, res, 200, { accounts });
      return;
    }

    if (method === "POST" && pathname === "/api/accounts/onboarding") {
      const body = await readJsonBody(req);
      const parsed = StartAccountOnboardingRequestSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(req, res, 400, {
          error: "invalid_onboarding_request",
          message: parsed.error.issues[0]?.message ?? "Invalid onboarding request",
        });
        return;
      }
      try {
        const session = await accountManager.startOnboarding(parsed.data);
        sendJson(req, res, 201, { session });
      } catch (err) {
        if (err instanceof AccountConflictError) {
          sendJson(req, res, 409, { error: "onboarding_conflict", message: err.message });
          return;
        }
        if (err instanceof SymlinkUnavailableError) {
          sendJson(req, res, 500, { error: "symlink_unavailable", message: err.message });
          return;
        }
        throw err;
      }
      return;
    }

    const onboardingSessionMatch = /^\/api\/accounts\/onboarding\/([^/]+)$/.exec(pathname);
    if (method === "GET" && onboardingSessionMatch) {
      const sessionId = safeDecodePathParam(onboardingSessionMatch[1]!);
      const session = accountManager.getOnboardingSession(sessionId);
      if (!session) {
        sendJson(req, res, 404, { error: "onboarding_session_not_found" });
        return;
      }
      sendJson(req, res, 200, { session });
      return;
    }

    const onboardingActionMatch = /^\/api\/accounts\/onboarding\/([^/]+)\/(input|cancel)$/.exec(
      pathname,
    );
    if (method === "POST" && onboardingActionMatch) {
      const sessionId = safeDecodePathParam(onboardingActionMatch[1]!);
      const action = onboardingActionMatch[2];
      try {
        if (action === "input") {
          const body = await readJsonBody(req);
          const parsed = SubmitAccountOnboardingInputRequestSchema.safeParse(body);
          if (!parsed.success) {
            sendJson(req, res, 400, {
              error: "invalid_onboarding_input",
              message: parsed.error.issues[0]?.message ?? "Invalid onboarding input",
            });
            return;
          }
          const session = await accountManager.submitOnboardingInput(sessionId, parsed.data.input);
          sendJson(req, res, 200, { session });
          return;
        }
        const session = await accountManager.cancelOnboarding(sessionId);
        sendJson(req, res, 200, { session });
        return;
      } catch (err) {
        if (err instanceof OnboardingSessionNotFoundError) {
          sendJson(req, res, 404, { error: "onboarding_session_not_found", message: err.message });
          return;
        }
        if (err instanceof AccountConflictError) {
          sendJson(req, res, 409, { error: "onboarding_conflict", message: err.message });
          return;
        }
        throw err;
      }
    }

    const accountPolicyMatch = /^\/api\/accounts\/([^/]+)\/policy$/.exec(pathname);
    if (method === "PATCH" && accountPolicyMatch) {
      const decodedProvider = safeDecodePathParam(accountPolicyMatch[1]!);
      const parsedProvider = ProviderIdSchema.safeParse(decodedProvider);
      if (!parsedProvider.success) {
        sendJson(req, res, 404, { error: "provider_not_found" });
        return;
      }
      const body = await readJsonBody(req);
      const parsed = UpdateProviderAccountPolicyPatchSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(req, res, 400, {
          error: "invalid_account_policy_patch",
          message: parsed.error.issues[0]?.message ?? "Invalid account policy patch",
        });
        return;
      }
      const policy = await accountManager.updatePolicy(parsedProvider.data, parsed.data);
      sendJson(req, res, 200, { policy, accounts: accountManager.getState() });
      return;
    }

    const accountOrderMatch = /^\/api\/accounts\/([^/]+)\/order$/.exec(pathname);
    if (method === "PUT" && accountOrderMatch) {
      const decodedProvider = safeDecodePathParam(accountOrderMatch[1]!);
      const parsedProvider = ProviderIdSchema.safeParse(decodedProvider);
      if (!parsedProvider.success) {
        sendJson(req, res, 404, { error: "provider_not_found" });
        return;
      }
      const body = await readJsonBody(req);
      const parsed = ReorderProviderAccountsRequestSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(req, res, 400, {
          error: "invalid_account_order",
          message: parsed.error.issues[0]?.message ?? "Invalid account order",
        });
        return;
      }
      try {
        const accounts = await accountManager.reorderAccounts(
          parsedProvider.data,
          parsed.data.accountIds,
        );
        sendJson(req, res, 200, { accounts });
      } catch (err) {
        if (err instanceof AccountValidationError) {
          sendJson(req, res, 400, { error: "invalid_account_order", message: err.message });
          return;
        }
        throw err;
      }
      return;
    }

    const workspaceOrderMatch = /^\/api\/accounts\/([^/]+)\/workspace-orders$/.exec(pathname);
    if ((method === "PUT" || method === "DELETE") && workspaceOrderMatch) {
      const decodedProvider = safeDecodePathParam(workspaceOrderMatch[1]!);
      const parsedProvider = ProviderIdSchema.safeParse(decodedProvider);
      if (!parsedProvider.success) {
        sendJson(req, res, 404, { error: "provider_not_found" });
        return;
      }
      if (method === "PUT") {
        const body = await readJsonBody(req);
        const parsed = SetWorkspaceAccountOrderRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(req, res, 400, {
            error: "invalid_workspace_account_order",
            message: parsed.error.issues[0]?.message ?? "Invalid workspace account order",
          });
          return;
        }
        try {
          const accounts = await accountManager.setWorkspaceAccountOrder(
            parsedProvider.data,
            parsed.data.workspaceKey,
            parsed.data.accountIds,
          );
          sendJson(req, res, 200, { accounts });
        } catch (err) {
          if (err instanceof AccountValidationError) {
            sendJson(req, res, 400, {
              error: "invalid_workspace_account_order",
              message: err.message,
            });
            return;
          }
          throw err;
        }
        return;
      }
      const workspaceKey = url.searchParams.get("workspaceKey") ?? "";
      try {
        const accounts = await accountManager.clearWorkspaceAccountOrder(
          parsedProvider.data,
          workspaceKey,
        );
        sendJson(req, res, 200, { accounts });
      } catch (err) {
        if (err instanceof AccountValidationError) {
          sendJson(req, res, 400, {
            error: "invalid_workspace_account_order",
            message: err.message,
          });
          return;
        }
        throw err;
      }
      return;
    }

    const accountSubActionMatch =
      /^\/api\/accounts\/([^/]+)\/([^/]+)\/(reset-cooldown|reauth)$/.exec(pathname);
    if (method === "POST" && accountSubActionMatch) {
      const decodedProvider = safeDecodePathParam(accountSubActionMatch[1]!);
      const parsedProvider = ProviderIdSchema.safeParse(decodedProvider);
      if (!parsedProvider.success) {
        sendJson(req, res, 404, { error: "provider_not_found" });
        return;
      }
      const accountId = safeDecodePathParam(accountSubActionMatch[2]!);
      if (!ACCOUNT_ID_PATTERN.test(accountId)) {
        sendJson(req, res, 400, { error: "invalid_account_id", message: "Invalid account ID" });
        return;
      }
      const action = accountSubActionMatch[3];
      try {
        if (action === "reset-cooldown") {
          const account = await accountManager.resetCooldown(parsedProvider.data, accountId);
          sendJson(req, res, 200, { account });
          return;
        }
        const body = await readJsonBody(req, { allowEmpty: true });
        const parsed = StartAccountReauthRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(req, res, 400, {
            error: "invalid_reauth_request",
            message: parsed.error.issues[0]?.message ?? "Invalid reauth request",
          });
          return;
        }
        const session = await accountManager.startReauth(
          parsedProvider.data,
          accountId,
          parsed.data,
        );
        sendJson(req, res, 201, { session });
        return;
      } catch (err) {
        if (err instanceof AccountNotFoundError) {
          sendJson(req, res, 404, { error: "account_not_found", message: err.message });
          return;
        }
        if (err instanceof AccountValidationError) {
          sendJson(req, res, 400, { error: "invalid_reauth_request", message: err.message });
          return;
        }
        if (err instanceof AccountConflictError) {
          sendJson(req, res, 409, { error: "account_conflict", message: err.message });
          return;
        }
        if (err instanceof SymlinkUnavailableError) {
          sendJson(req, res, 500, { error: "symlink_unavailable", message: err.message });
          return;
        }
        throw err;
      }
    }

    const accountItemMatch = /^\/api\/accounts\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (accountItemMatch && (method === "PATCH" || method === "DELETE")) {
      const decodedProvider = safeDecodePathParam(accountItemMatch[1]!);
      const parsedProvider = ProviderIdSchema.safeParse(decodedProvider);
      if (!parsedProvider.success) {
        sendJson(req, res, 404, { error: "provider_not_found" });
        return;
      }
      const accountId = safeDecodePathParam(accountItemMatch[2]!);
      if (!ACCOUNT_ID_PATTERN.test(accountId)) {
        sendJson(req, res, 400, { error: "invalid_account_id", message: "Invalid account ID" });
        return;
      }
      try {
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const parsed = UpdateProviderAccountPatchSchema.safeParse(body);
          if (!parsed.success) {
            sendJson(req, res, 400, {
              error: "invalid_account_patch",
              message: parsed.error.issues[0]?.message ?? "Invalid account patch",
            });
            return;
          }
          const account = await accountManager.updateAccount(
            parsedProvider.data,
            accountId,
            parsed.data,
          );
          sendJson(req, res, 200, { account });
          return;
        }
        const result = await accountManager.removeAccount(parsedProvider.data, accountId);
        sendJson(req, res, 200, result);
        return;
      } catch (err) {
        if (err instanceof AccountNotFoundError) {
          sendJson(req, res, 404, { error: "account_not_found", message: err.message });
          return;
        }
        if (err instanceof AccountConflictError) {
          sendJson(req, res, 409, { error: "account_conflict", message: err.message });
          return;
        }
        throw err;
      }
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

    if (
      method === "GET" &&
      resolvedStaticRoot &&
      !pathname.startsWith("/api/") &&
      pathname !== "/ws"
    ) {
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const candidate = resolve(resolvedStaticRoot, rel);
      const rootWithSep = resolvedStaticRoot.endsWith("/")
        ? resolvedStaticRoot
        : `${resolvedStaticRoot}/`;

      const serveFile = async (filePath: string): Promise<boolean> => {
        try {
          const real = await realpath(filePath);
          if (real !== resolvedStaticRoot && !real.startsWith(rootWithSep)) {
            return false;
          }
          const st = await stat(real);
          if (!st.isFile()) return false;
          const body = await readFile(real);
          const mime = STATIC_MIME_TYPES[extname(real).toLowerCase()] ?? "application/octet-stream";
          res.writeHead(200, {
            "content-type": mime,
            "content-security-policy": "frame-ancestors 'none'",
            "x-content-type-options": "nosniff",
          });
          res.end(body);
          return true;
        } catch {
          return false;
        }
      };

      if (candidate === resolvedStaticRoot || candidate.startsWith(rootWithSep)) {
        if (await serveFile(candidate)) return;
      }
      if (await serveFile(join(resolvedStaticRoot, "index.html"))) return;
    }

    sendJson(req, res, 404, { error: "not_found" });
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleHttpRequest(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof ChatProviderUnavailableError || err instanceof ChatSettingsHeldError) {
        sendJson(req, res, 409, providerError(err));
        return;
      }
      if (err instanceof ChatSharedError) {
        sendJson(req, res, 409, sharedProject(err));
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
    verifyClient: (info, done) => {
      if (
        !isLocalLoopbackAuthorized(info.req, {
          boundHost: config.host,
          allowedOrigins,
        })
      ) {
        done(false, 403, "Forbidden origin");
        return;
      }
      done(true);
    },
  });

  const aliveSockets = new WeakMap<WebSocket, boolean>();
  const heartbeatTimer = setInterval(() => {
    if (!wss) return;
    for (const client of wss.clients) {
      if (aliveSockets.get(client) === false) {
        client.terminate();
        continue;
      }
      aliveSockets.set(client, false);
      try {
        client.ping();
      } catch {
        client.terminate();
      }
    }
  }, WS_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();
  if (options.checkCliUpdates) cliUpdates.start();

  const sendWs = (
    socket: WebSocket,
    payload: unknown,
    opts?: { bypassBackpressure?: boolean },
  ) => {
    if (socket.readyState !== socket.OPEN) return;
    if (!opts?.bypassBackpressure && socket.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      socket.terminate();
      return;
    }
    try {
      socket.send(JSON.stringify(payload), (err) => {
        if (err) {
          socket.terminate();
        }
      });
    } catch {
      socket.terminate();
    }
  };

  wss.on("connection", (socket, req) => {
    const params = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
    const only = params.get("only");
    if (params.get("chatPatches") === "1") frames.set(socket, new ChatFrameWriter());
    if (only === "sidebar") sidebarSockets.add(socket);
    const sendHello = () => sendWs(
      socket, only === "sidebar" ? buildSidebarHello() : buildHelloPayload(), { bypassBackpressure: true },
    );
    aliveSockets.set(socket, true);
    const terminals = new TerminalStreams(ptyManager, (message) => sendWs(socket, message), {
      client: `local:${randomUUID()}`,
    });

    socket.on("pong", () => {
      aliveSockets.set(socket, true);
    });
    socket.on("error", () => {
      socket.terminate();
    });

    sendHello();

    socket.on("message", (raw) => {
      try {
        let parsedRaw: unknown;
        try {
          parsedRaw = JSON.parse(raw.toString("utf8"));
        } catch {
          sendWs(socket, {
            type: "error",
            code: "invalid_message",
            message: "WebSocket frame must be valid JSON",
          });
          return;
        }

        const daemonParsed = DaemonClientMessageSchema.safeParse(parsedRaw);
        if (daemonParsed.success) {
          const msg = daemonParsed.data;
          if (msg.type === "request_sync") {
            sendHello();
            return;
          }
          if (msg.type === "update_sidebar_state") {
            void updateSidebarState(msg.patch).catch(() => {
              sendWs(socket, {
                type: "error",
                requestId: msg.requestId,
                code: "persist_failed",
                message: "Failed to persist sidebar state",
              });
            });
            return;
          }
        }

        const parsed = WsClientMessageSchema.safeParse(parsedRaw);
        if (!parsed.success) {
          sendWs(socket, {
            type: "error",
            code: "invalid_message",
            message: parsed.error.issues[0]?.message ?? "Invalid WS message",
          });
          return;
        }

        if (parsed.data.type === "client_presence") {
          notifications.setPresence(socket, parsed.data.chatId);
          if (parsed.data.chatId) void chatRuntime.markResultSeen(parsed.data.chatId);
          return;
        }
        terminals.handle(parsed.data);
      } catch {
        sendWs(socket, { type: "ws_error", error: "internal_error" });
      }
    });

    socket.once("close", () => {
      notifications.removeClient(socket);
      terminals.dispose();
    });
  });
  // `ws` hands the HTTP server's errors to this object; unheard, a taken port is thrown past
  // the `reject` below and the start never ends.
  wss.on("error", (error) => console.error("[gomsoon] server error:", error.message));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  // Dedicated loopback-only MCP server so sandboxed agents can reach authenticated `/mcp`
  // while Seatbelt blocks outbound connections to the daemon's main HTTP/WS API port.
  mcpServer = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (
      pathname !== "/mcp"
      || req.headers.origin !== undefined
      || !isLoopbackAddress(req.socket.remoteAddress)
    ) {
      sendJson(req, res, 403, { error: "forbidden" });
      return;
    }
    await agentTools.handleSandboxed(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    mcpServer!.once("error", reject);
    mcpServer!.listen(0, "127.0.0.1", () => {
      mcpServer!.off("error", reject);
      resolve();
    });
  });

  await syncRelayRuntime();
  await schedules.start().catch((err) => {
    console.error("[gomsoon] the schedules could not be read:", err);
  });
  await agentTools.start().catch((err) => {
    console.error("Could not restore agent notifications:", err);
  });
  // Last, so that every built-in tool already holds its name.
  await plugins.start().catch((err) => {
    console.error("[gomsoon] the plugins could not be read:", err);
  });

  chatRuntime.startRecovery();
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : config.port;
  await installCli({ homeDir, port: actualPort }).catch((err) => {
    console.warn("[gomsoon] could not set up the gomsoon command:", err);
  });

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
    buildAccountLaunch,
    resolveProfileLaunch: (profileId, overrides) =>
      providerRegistry.resolveProfileLaunch(profileId, overrides),
    getAccountsState: () => accountManager.getState(),
    discoverDefaultAccounts: (providers, discoverOptions) =>
      accountManager.discoverDefaultAccounts(providers, discoverOptions),
    reorderProviderAccounts: (provider, accountIds) =>
      accountManager.reorderAccounts(provider, accountIds),
    setWorkspaceAccountOrder: (provider, workspaceKey, accountIds) =>
      accountManager.setWorkspaceAccountOrder(provider, workspaceKey, accountIds),
    clearWorkspaceAccountOrder: (provider, workspaceKey) =>
      accountManager.clearWorkspaceAccountOrder(provider, workspaceKey),
    updateProviderAccount: (provider, accountId, patch) =>
      accountManager.updateAccount(provider, accountId, patch),
    updateProviderAccountPolicy: (provider, patch) =>
      accountManager.updatePolicy(provider, patch),
    resetAccountCooldown: (provider, accountId) =>
      accountManager.resetCooldown(provider, accountId),
    setAccountRuntimeStatus: (provider, accountId, update) =>
      accountManager.setAccountRuntimeStatus(provider, accountId, update),
    removeProviderAccount: (provider, accountId) =>
      accountManager.removeAccount(provider, accountId),
    startAccountOnboarding: (request) => accountManager.startOnboarding(request),
    startAccountReauth: (provider, accountId, reauthOptions) =>
      accountManager.startReauth(provider, accountId, reauthOptions),
    getAccountOnboardingSession: (sessionId) =>
      accountManager.getOnboardingSession(sessionId),
    listAccountOnboardingSessions: () => accountManager.listOnboardingSessions(),
    submitAccountOnboardingInput: (sessionId, input) =>
      accountManager.submitOnboardingInput(sessionId, input),
    cancelAccountOnboarding: (sessionId) => accountManager.cancelOnboarding(sessionId),
    listNativeSessions: (listOptions) => sessionImportService.listNativeSessions(listOptions),
    importAllActiveSessions: (request) => sessionImportService.importAllActiveSessions(request),
    importNativeSession: (request) => sessionImportService.importSingleSession(request),
    listWorkspaces: () => sessionImportService.listWorkspaces(),
    listImportedSessions: (listOptions) => sessionImportService.listImportedSessions(listOptions),
    getSessionTranscript: (sessionId) => sessionImportService.getTranscript(sessionId),
    archiveSession: (sessionId) => agentTools.setImportedArchived(sessionId, true),
    unarchiveSession: (sessionId) => agentTools.setImportedArchived(sessionId, false),
    getRelayStatus,
    reconnectRelayNow,
    userLeftMac: () => notifications.userLeft(),
    rotateRelayRoute: rotateRelayRouteNow,
    createPairingOffer,
    listPairedDevices: () => pairingStore.listDevices(),
    revokePairedDevice,
    listChatSessions: () => chatRuntime.listSessions(),
    getWorkspaceDiff: async (workspaceId, scope = "uncommitted") => {
      const ws = sessionImportService.getWorkspace(workspaceId);
      if (!ws) return null;
      return computeWorkspaceGitDiff({ workspaceId: ws.id, cwd: ws.cwd, scope });
    },
    getWorkspacePullRequest: async (workspaceId) => {
      const ws = sessionImportService.getWorkspace(workspaceId);
      if (!ws) return null;
      return fetchWorkspacePullRequest({ workspaceId: ws.id, cwd: ws.cwd });
    },
    listTerminals: (workspaceId) => ptyManager.list(workspaceId),
    previewShare: (project) => sharing.preview(project),
    startShare: (project, consentRevision) => sharing.startShare(project, consentRevision),
    team: {
      serve: serveMember,
      connectOwner: serveOwner,
      owner: ownerDesk({
        preview: (project) => sharing.preview(project),
        startShare: (project, revision, cancel) => sharing.startShare(project, revision, cancel),
        covered: (share) => sharing.covered(share),
        // Beside the folder of share records, which holds nothing but those.
        requests: join(homeDir, "team-share-requests.json"),
      }),
    },
    close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        cliUpdates.dispose();
        clearInterval(heartbeatTimer);
        // Before the turns are stopped, so that a share still waiting for them is not started.
        sharing.abandon();
        const sidebarClosed = sidebarArchive.close();
        const worktreesClosed = worktrees?.close();
        // Cut remote access first so paired devices cannot start work during teardown.
        for (const channel of authenticatedRemoteChannels.keys()) {
          channel.close(1001, "daemon_shutdown");
        }
        authenticatedRemoteChannels.clear();
        clearTimeout(inviteExpiryTimer);
        const relayStop = enqueueRelayMutation(async () => {
          const current = relayController;
          relayController = null;
          activeRelayUrl = undefined;
          await current?.stop();
        });
        if (wss) {
          for (const client of wss.clients) {
            client.terminate();
          }
        }
        // Stop accepting new HTTP/WS connections immediately and clean up PTYs/turns/onboarding
        // concurrently so slow HTTP drains never delay process cleanup.
        const wsClose = wss
          ? new Promise<void>((resolve) => wss?.close(() => resolve()))
          : Promise.resolve();
        const httpClose = new Promise<void>((resolve) => server.close(() => resolve()));
        const mcpClose = mcpServer
          ? new Promise<void>((resolve) => mcpServer!.close(() => resolve()))
          : Promise.resolve();
        server.closeIdleConnections?.();
        mcpServer?.closeIdleConnections?.();
        ptyManager.disposeAll();
        agentTools.beginClose();
        notifications.close();
        const phonesClosed = phones.close();
        const schedulesClosed = schedules!.close();
        const pluginsClosed = plugins!.close();
        // Dispose chatRuntime and providerRegistry BEFORE accountManager so in-flight turns can
        // persist quota_wait_cancelled / cooldowns cleanly before AccountManager rejects writes.
        await Promise.allSettled([
          relayStop,
          sidebarClosed,
          worktreesClosed,
          phonesClosed,
          schedulesClosed,
          pluginsClosed,
          mutationQueue,
          configWriteQueue,
          usage.close(),
          chatRuntime.dispose(),
          providerRegistry.dispose(),
        ]);
        await Promise.allSettled([accountManager.dispose(), agentTools.settle()]);
        // After the turns: nothing reads or asks about shared work any more.
        await sharing.close().finally(forgetTeamRequests).catch((err) => {
          console.error("[gomsoon] the shared project records could not be saved:", err);
        });
        messageIndex?.close();
        server.closeAllConnections?.();
        mcpServer?.closeAllConnections?.();
        await Promise.allSettled([
          wsClose,
          mcpClose,
          Promise.race([
            httpClose,
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 1500);
              t.unref();
            }),
          ]),
        ]);
      })();
      return closePromise;
    },
  };
}
