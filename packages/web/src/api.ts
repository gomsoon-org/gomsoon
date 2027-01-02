import { activeComputer, computerKey, desktopMac, openComputer, saveComputer } from "./mac-hosts";
import { observeForeground } from "./mac-monitor";
import { RemoteRelayClient } from "./remote-client";
import { ChatFrameReader, CliUpdatesSchema, CatalogStatusSchema, MarketCatalogSchema, ProviderCatalogSnapshotSchema } from "@gomsoon/protocol";
import type {
  CatalogStatus,
  UsageAccount,
  FolderListing, PromptSuggestion,
  NotificationDelivery,
  AccountOnboardingSession,
  AccountsSnapshotResponse,
  AccountsState,
  AgentProfile,
  ChatSessionProvider,
  ChatSessionState,
  OpenSideChatRequest,
  RewindChatRequest,
  SendTurnRequest,
  CreateScheduleRequest,
  DaemonConfigPatch,
  GitDiffScope,
  ImportAllActiveSessionsResponse,
  ImportedSessionRecord,
  LoginItemStatus,
  NativeSessionProvider,
  NativeSessionsListResponse,
  PairedDevice,
  PairedPhoneNotification,
  PhoneNotificationPreferences,
  PushPreferencesPatch,
  PluginList,
  PluginLogEntry,
  PluginSummary,
  PluginUpdateCheck,
  PairingOfferResponse,
  SandboxMode,
  PermissionDecision,
  PermissionMode,
  UpdateChatSettingsRequest,
  UpdateSessionGoalRequest,
  PermissionRequest,
  ProviderAccount,
  ProviderCatalogSnapshot,
  ProviderId,
  OlderChatMessages,
  RedactedDaemonConfig,
  RelayStatusSnapshot,
  RemoteSessionCursor,
  RemoteSessionPage,
  RemoveProviderAccountResponse,
  Schedule,
  ScheduleSummary,
  SessionTranscript,
  SidebarState,
  SidebarStatePatch,
  TerminalSessionSummary,
  UpdateScheduleRequest,
  CreateWorktreeRequest,
  WorkspaceDiffResponse,
  WorkspacePullRequestResponse,
  WorkspaceRecord,
  TeardownDecision,
  WorkspaceRemoval,
  WorkspaceSetupDecision,
  WorktreeOptions,
  WorktreeSetup,
  WsClientMessage,
  AttachmentChunkResponse,
  AttachmentStatus,
} from "@gomsoon/protocol";
import { UsageSnapshotSchema, DeleteChatResultSchema, StoredFollowUpSettingsSchema, OlderChatMessagesSchema } from "@gomsoon/protocol";
import { ForkPreviewSchema, type ForkPreview, type ForkRequest } from "@gomsoon/protocol";
import { olderMessagesPath } from "./older-messages";
import { checkRemoteMessage, readChat, readSessionPage } from "./remote-messages";
import {
  isLocalOnlyDaemonPath,
  sharedRemoteClient,
  type RemoteConnectionPhase,
  type StoredRemoteHost,
} from "./remote-client";
import type { AccountsApi } from "./accounts/accounts-store";
import { markPairingLinkUsed } from "./pairing-deeplink";
import type { UploadApi } from "./attachments/upload";
import type { ChatWsEvent } from "./workspace-state";
import type { CustomAgent, CustomAgentInput } from "./lib/custom-agents";
import { rememberProviderNames } from "./lib/provider-labels";
import type { FollowUpAction, FollowUpSettings } from "./lib/follow-ups";
import { isOfficeFilePath } from "./lib/file-preview";

export type { RemoteConnectionPhase, StoredRemoteHost } from "./remote-client";

export interface CreatedWorktreeWorkspace {
  workspace: WorkspaceRecord;
  /** False when the branch was already checked out somewhere and that folder was opened. */
  created: boolean;
  setup: WorktreeSetup;
  warnings: string[];
}

export function isNativeMobileRuntime(): boolean {
  const cap = (
    globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }
  ).Capacitor;
  try {
    return Boolean(cap?.isNativePlatform?.());
  } catch {
    return false;
  }
}

export function getActiveRemoteHost(): StoredRemoteHost | null {
  return sharedRemoteClient.getStoredHost();
}

export function getRemoteConnectionPhase(): RemoteConnectionPhase {
  return sharedRemoteClient.getConnectionPhase();
}

export async function pairWithRemoteOffer(uri: string, deviceName?: string): Promise<StoredRemoteHost> {
  if (desktopMac) {
    const client = new RemoteRelayClient({ storage: null });
    try {
      const host = await client.pairWithOfferUri(uri, deviceName);
      saveComputer(host);
      markPairingLinkUsed(uri);
      openComputer(computerKey(host));
      return host;
    } finally {
      client.disconnectAndForget();
    }
  }
  const host = await sharedRemoteClient.pairWithOfferUri(uri, deviceName);
  markPairingLinkUsed(uri);
  return host;
}

export function disconnectRemoteHost(): void {
  sharedRemoteClient.disconnectAndForget();
}

export async function fetchCliUpdates(refresh = false) {
  return CliUpdatesSchema.parse(await requestJson(
    `/api/cli-updates${refresh ? "?refresh=1" : ""}`,
  ));
}

export async function updateCli(provider: string, version: string) {
  return CliUpdatesSchema.parse(await requestJson(
    `/api/cli-updates/${encodeURIComponent(provider)}`, sending("POST", { version }),
  ));
}

export async function fetchUsage(refresh: boolean | UsageAccount = false) {
  if (typeof refresh !== "boolean") {
    const query = new URLSearchParams({ provider: refresh.provider, accountId: refresh.accountId });
    return UsageSnapshotSchema.parse(await requestJson<unknown>(`/api/usage/account?${query}`));
  }
  return UsageSnapshotSchema.parse(await requestJson<unknown>(
    `/api/usage${refresh ? "?refresh=1" : ""}`,
  ));
}

export function reconnectRemoteHost(): void {
  void sharedRemoteClient.reconnect();
}

export function subscribeRemoteHost(listener: (host: StoredRemoteHost | null) => void): () => void {
  return sharedRemoteClient.subscribe({ onHostChange: listener });
}

export function subscribeRemoteConnectionStatus(listener: (connected: boolean) => void): () => void {
  return sharedRemoteClient.subscribe({ onStatusChange: listener });
}

function getDaemonWsUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws?chatPatches=1`;
}

async function requestJson<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
  const hostKey = getActiveRemoteHost()?.deviceId ?? null;
  const result = await sendRequest<T>(path, init, timeoutMs);
  if ((getActiveRemoteHost()?.deviceId ?? null) !== hostKey) {
    // The caller would otherwise apply one host's data to another host's view.
    throw new Error("The connected host changed during the request");
  }
  return result;
}

/** A chat from this Mac's own daemon is taken as it is; one from a paired Mac is checked first. */
async function requestChat(path: string, init?: RequestInit, timeoutMs?: number): Promise<ChatSessionState> {
  const { session } = await requestJson<{ session: ChatSessionState }>(path, init, timeoutMs);
  return sharedRemoteClient.isRemoteMode() ? readChat(session) : session;
}

async function sendRequest<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
  if (desktopMac && computerKey(getActiveRemoteHost()) !== activeComputer) {
    throw new Error("The selected Mac is no longer connected.");
  }
  if (sharedRemoteClient.isRemoteMode()) {
    if (isLocalOnlyDaemonPath(path)) {
      throw new Error(
        "This setting is local-only on your Mac and cannot be sent to a remote host.",
      );
    }
    if (desktopMac && init?.method && init.method !== "GET" && !sharedRemoteClient.isConnected()) {
      throw new Error("This Mac is offline. Try again when it reconnects.");
    }
    return sharedRemoteClient.requestJson<T>(path, {
      method: init?.method,
      body: typeof init?.body === "string" ? init.body : undefined,
      timeoutMs,
    });
  }
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let commandVersion: string | undefined;
    let code: string | undefined;
    let message = `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as { message?: string; error?: string; commandVersion?: string };
      if (body.error === "command_changed") commandVersion = body.commandVersion;
      code = body.error;
      message = body.message ?? body.error ?? message;
    } catch {
      // ignore non-json error body
    }
    throw Object.assign(new Error(message), { status: res.status, code, commandVersion });
  }
  return (await res.json()) as T;
}

export function fetchNativeSessions(options?: {
  providers?: NativeSessionProvider[];
}): Promise<NativeSessionsListResponse> {
  const params = new URLSearchParams();
  if (options?.providers?.length) {
    params.set("providers", options.providers.join(","));
  }
  const qs = params.toString();
  return requestJson<NativeSessionsListResponse>(
    `/api/sessions/native${qs ? `?${qs}` : ""}`,
  );
}

export function importAllActiveSessions(options?: {
  providers?: NativeSessionProvider[];
}): Promise<ImportAllActiveSessionsResponse> {
  return requestJson<ImportAllActiveSessionsResponse>("/api/sessions/import-all", {
    method: "POST",
    body: JSON.stringify(options ?? {}),
  });
}

export async function fetchWorkspaces(): Promise<WorkspaceRecord[]> {
  const res = await requestJson<{ workspaces: WorkspaceRecord[] }>("/api/workspaces");
  return res.workspaces;
}

export async function createWorkspace(input: {
  cwd: string;
  name?: string;
}): Promise<{ workspace: WorkspaceRecord; created: boolean }> {
  return requestJson<{ workspace: WorkspaceRecord; created: boolean }>("/api/workspaces", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

const workspacePath = (id: string) => `/api/workspaces/${encodeURIComponent(id)}`;

export function updateWorkspaceSandbox(
  workspaceId: string,
  sandboxMode: SandboxMode,
): Promise<{ workspace: WorkspaceRecord }> {
  return requestJson<{ workspace: WorkspaceRecord }>(
    `${workspacePath(workspaceId)}/sandbox`,
    { method: "PATCH", body: JSON.stringify({ sandboxMode }) },
  );
}

export function fetchWorktreeOptions(workspaceId: string): Promise<WorktreeOptions> {
  return requestJson<WorktreeOptions>(`${workspacePath(workspaceId)}/worktrees`);
}

/** `workspaceId` is any workspace of the repository. A large checkout takes a while. */
export function createWorktreeWorkspace(
  workspaceId: string,
  input: CreateWorktreeRequest,
): Promise<CreatedWorktreeWorkspace> {
  return requestJson<CreatedWorktreeWorkspace>(
    `${workspacePath(workspaceId)}/worktrees`,
    { method: "POST", body: JSON.stringify(input) },
    150_000,
  );
}

/** Allows or skips the setup commands a new worktree's repository asks for. */
export function decideWorkspaceSetup(
  workspaceId: string,
  decision: WorkspaceSetupDecision,
): Promise<{ setup: WorktreeSetup }> {
  return requestJson<{ setup: WorktreeSetup }>(`${workspacePath(workspaceId)}/setup`, {
    method: "POST",
    body: JSON.stringify(decision),
  });
}

export function fetchWorkspaceRemoval(workspaceId: string): Promise<WorkspaceRemoval> {
  return requestJson<WorkspaceRemoval>(
    `${workspacePath(workspaceId)}/removal`,
    undefined,
    120_000,
  );
}

/** `confirm` is the `confirmation` of the removal that was shown. */
export async function archiveWorkspace(
  workspaceId: string,
  confirm?: string,
  teardown?: TeardownDecision,
): Promise<void> {
  await requestJson(
    `${workspacePath(workspaceId)}/archive`,
    { method: "POST", body: JSON.stringify({ confirm, teardown }) },
    // Longer than the daemon gives git to delete a large folder.
    720_000,
  );
}

export function fetchWorkspaceDiff(
  workspaceId: string,
  scope: GitDiffScope = "uncommitted",
): Promise<WorkspaceDiffResponse> {
  return requestJson<WorkspaceDiffResponse>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/diff?scope=${encodeURIComponent(scope)}`,
  );
}

export function fetchWorkspacePullRequest(
  workspaceId: string,
): Promise<WorkspacePullRequestResponse> {
  return requestJson<WorkspacePullRequestResponse>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/pr`,
  );
}

export async function fetchImportedSessions(
  includeArchived = false,
): Promise<ImportedSessionRecord[]> {
  const res = await requestJson<{ sessions: ImportedSessionRecord[] }>(
    `/api/sessions/imported${includeArchived ? "?includeArchived=1" : ""}`,
  );
  return res.sessions;
}

export function fetchSessionTranscript(sessionId: string): Promise<SessionTranscript> {
  return requestJson<SessionTranscript>(
    `/api/sessions/${encodeURIComponent(sessionId)}/transcript`,
  );
}

export async function archiveSession(sessionId: string): Promise<ImportedSessionRecord> {
  const res = await requestJson<{ session: ImportedSessionRecord }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/archive`,
    { method: "POST" },
  );
  return res.session;
}

export async function unarchiveSession(sessionId: string): Promise<ImportedSessionRecord> {
  const res = await requestJson<{ session: ImportedSessionRecord }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/unarchive`,
    { method: "POST" },
  );
  return res.session;
}

/** Every provider list goes through here, so that names are known before it is shown. */
async function requestProviders(path: string, init?: RequestInit): Promise<ProviderCatalogSnapshot[]> {
  const res = await requestJson<{ providers: ProviderCatalogSnapshot[] }>(path, init);
  const providers = res.providers.flatMap(entry => {
    const parsed = ProviderCatalogSnapshotSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  rememberProviderNames(providers);
  return providers;
}

export function fetchProviderCatalogs(): Promise<ProviderCatalogSnapshot[]> {
  return requestProviders("/api/providers");
}

async function requestAgentCatalog(init?: RequestInit): Promise<CatalogStatus[]> {
  const { agents } = await requestJson<{ agents: unknown[] }>("/api/agent-catalog", init);
  return agents.flatMap((entry) => {
    const parsed = CatalogStatusSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

export function fetchAgentCatalog(): Promise<CatalogStatus[]> {
  return requestAgentCatalog();
}

export function updateAgentCatalog(id: string, enabled?: boolean): Promise<CatalogStatus[]> {
  return requestAgentCatalog({
    method: "POST",
    body: JSON.stringify({ id, enabled }),
  });
}

async function requestCustomAgents(init?: RequestInit): Promise<CustomAgent[]> {
  const { agents } = await requestJson<{ agents: CustomAgent[] }>("/api/custom-agents", init);
  rememberProviderNames(agents.map((agent) => ({ provider: agent.id, displayName: agent.name })));
  return agents;
}

export function fetchCustomAgents(): Promise<CustomAgent[]> {
  return requestCustomAgents();
}

/** Adds an agent without an ID, or replaces the one with it. */
export function saveCustomAgent(agent: CustomAgentInput): Promise<CustomAgent[]> {
  return requestCustomAgents({ method: "POST", body: JSON.stringify(agent) });
}

export async function fetchChatSessions(): Promise<ChatSessionState[]> {
  // A paired Mac sends summaries in its hello; full transcripts of every chat would not fit a frame.
  if (sharedRemoteClient.isRemoteMode()) return [];
  const res = await requestJson<{ sessions: ChatSessionState[] }>("/api/chat/sessions?sidebar=1");
  return res.sessions;
}

export async function createChatSession(input: {
  newWorktreeOnSend?: true;
  workspaceId: string | null;
  provider: ChatSessionProvider;
  title?: string;
  model?: string;
  reasoningEffort?: string;
  mode?: PermissionMode;
}): Promise<ChatSessionState> {
  return requestChat("/api/chat/sessions", { method: "POST", body: JSON.stringify(input) });
}

export function rewindChat(sessionId: string, request: RewindChatRequest): Promise<ChatSessionState> {
  return requestChat(`/api/chat/sessions/${encodeURIComponent(sessionId)}/rewind`, {
    method: "POST",
    body: JSON.stringify(request),
  });
}

export async function fetchChatSession(sessionId: string): Promise<ChatSessionState> {
  return requestChat(`/api/chat/sessions/${encodeURIComponent(sessionId)}`);
}

/** The daemon reads the whole folder to size a copy. */
const FORK_PREVIEW_TIMEOUT_MS = 120_000;
/** Longer than a large checkout or folder copy takes. */
const FORK_TIMEOUT_MS = 720_000;

/** What a fork from this message would start from. */
export async function previewChatFork(sessionId: string, messageId: string, retry?: ForkRequest): Promise<ForkPreview> {
  const preview = await requestJson<ForkPreview>(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/fork-preview`,
    sending("POST", retry ?? { messageId }),
    FORK_PREVIEW_TIMEOUT_MS,
  );
  // Checked, not rebuilt: the daemon wants back exactly what it showed.
  if (!ForkPreviewSchema.safeParse(preview).success) throw new Error("The app could not read the fork preview");
  return preview;
}

/** Sending the same `requestId` again returns the fork it already made. */
export function forkChat(sessionId: string, request: ForkRequest): Promise<ChatSessionState> {
  return requestChat(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/fork`,
    { method: "POST", body: JSON.stringify(request) },
    FORK_TIMEOUT_MS,
  );
}

/** Opens a side chat for a selected passage without interrupting the main chat. */
export function openSideChat(sessionId: string, request: OpenSideChatRequest): Promise<ChatSessionState> {
  return requestChat(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/side-chat`,
    { method: "POST", body: JSON.stringify(request) },
  );
}

/** What comes before the messages this device has of a paired Mac's chat. */
export async function fetchOlderMessages(session: Parameters<typeof olderMessagesPath>[0]): Promise<OlderChatMessages> {
  const parsed = OlderChatMessagesSchema.safeParse(await requestJson(olderMessagesPath(session)));
  if (!parsed.success) throw new Error("The app could not read the earlier messages");
  return parsed.data;
}

/** The next part of a paired Mac's session list. */
export async function fetchSessionPage(from: RemoteSessionCursor): Promise<RemoteSessionPage> {
  const path = `/api/sessions/page?chats=${from.chats}&imported=${from.imported}`;
  return readSessionPage(await requestJson<Record<string, unknown>>(path));
}

/** Saves the model, effort or access mode a chat's next turn runs with. */
export async function updateChatSettings(
  sessionId: string,
  change: UpdateChatSettingsRequest,
): Promise<ChatSessionState> {
  return requestChat(`/api/chat/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body: JSON.stringify(change),
  });
}

/** A chunk is about 128 KB on the wire, which a slow phone connection needs a while to send. */
const UPLOAD_TIMEOUT_MS = 90_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;

function attachmentsPath(sessionId: string, id?: string): string {
  const base = `/api/chat/sessions/${encodeURIComponent(sessionId)}/attachments`;
  return id ? `${base}/${encodeURIComponent(id)}` : base;
}

export const attachmentUploadApi: UploadApi = {
  create: (sessionId, request) =>
    requestJson<AttachmentStatus>(
      attachmentsPath(sessionId),
      { method: "POST", body: JSON.stringify(request) },
      UPLOAD_TIMEOUT_MS,
    ),
  chunk: (sessionId, id, chunk) =>
    requestJson<AttachmentStatus>(
      `${attachmentsPath(sessionId, id)}/chunk`,
      { method: "PUT", body: JSON.stringify(chunk) },
      UPLOAD_TIMEOUT_MS,
    ),
};

export function removeAttachment(sessionId: string, id: string): Promise<{ removed: boolean }> {
  return requestJson<{ removed: boolean }>(attachmentsPath(sessionId, id), { method: "DELETE" });
}

export async function fetchAttachmentPreview(sessionId: string, id: string): Promise<string | null> {
  const res = await requestJson<{ preview: string | null }>(
    `${attachmentsPath(sessionId, id)}/preview`,
  );
  return res.preview;
}

export function fetchAttachmentChunk(
  sessionId: string,
  id: string,
  offset: number,
  signal?: AbortSignal,
): Promise<AttachmentChunkResponse> {
  return requestJson<AttachmentChunkResponse>(
    `${attachmentsPath(sessionId, id)}/chunk?offset=${offset}`,
    signal ? { signal } : undefined,
    DOWNLOAD_TIMEOUT_MS,
  );
}

export async function sendChatTurn(
  sessionId: string,
  input: {
    prompt: string;
    firstFolder?: SendTurnRequest["firstFolder"];
    provider?: ChatSessionProvider;
    mode?: PermissionMode;
    model?: string | null;
    reasoningEffort?: string | null;
    clientRequestId?: string;
    attachmentIds?: string[];
    behavior?: SendTurnRequest["behavior"];
  },
): Promise<ChatSessionState> {
  const host = getActiveRemoteHost()?.deviceId;
  const send = (confirmedCommand?: string) => requestChat(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/turns`,
    { method: "POST", body: JSON.stringify({ ...input, confirmedCommand }) },
  );
  try {
    return await send();
  } catch (error) {
    if (!(error instanceof Error) || !("commandVersion" in error) ||
        typeof error.commandVersion !== "string" || host !== getActiveRemoteHost()?.deviceId ||
        !window.confirm("The agent command changed. Continue and share this chat with the new command?")) throw error;
    return send(error.commandVersion);
  }
}

const followUpSettingsPath = "/api/chat/follow-up-settings";

export async function getFollowUpSettings(): Promise<FollowUpSettings> {
  return StoredFollowUpSettingsSchema.parse(await requestJson(followUpSettingsPath));
}

export async function updateFollowUpSettings(change: Partial<FollowUpSettings>): Promise<FollowUpSettings> {
  return StoredFollowUpSettingsSchema.parse(await requestJson(followUpSettingsPath, sending("PATCH", change)));
}

/** Changes what waits to be sent in a chat, or how follow-ups are sent in every chat. */
export function sendFollowUpAction(sessionId: string, action: FollowUpAction): Promise<ChatSessionState> {
  return requestChat(`/api/chat/sessions/${encodeURIComponent(sessionId)}/follow-ups`, {
    method: "POST",
    body: JSON.stringify(action),
  });
}

export async function cancelChatTurn(
  sessionId: string,
  turnId?: string | null,
): Promise<boolean> {
  const res = await requestJson<{ cancelled: boolean }>(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/cancel`,
    { method: "POST", body: JSON.stringify(turnId ? { turnId } : {}) },
  );
  return res.cancelled;
}

/** Ends the Antigravity quota wait of a chat, so it tries again at once. */
export async function retryQuotaWait(sessionId: string): Promise<void> {
  await requestJson<{ retried: boolean }>(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/retry-quota`,
    { method: "POST" },
  );
}

export async function respondToPermission(
  sessionId: string,
  permissionId: string,
  decision: PermissionDecision,
  confirmedForm?: boolean,
): Promise<PermissionRequest> {
  const res = await requestJson<{ permission: PermissionRequest }>(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`,
    {
      method: "POST",
      body: JSON.stringify({ decision, confirmedForm }),
    },
  );
  return res.permission;
}

export async function resumeLoopPause(
  sessionId: string,
): Promise<{ session: ChatSessionState; turnId: string }> {
  const res = await requestJson<{ session: ChatSessionState; turnId: string }>(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/resume-loop`,
    { method: "POST", body: JSON.stringify({}) },
  );
  return {
    session: sharedRemoteClient.isRemoteMode() ? readChat(res.session) : res.session,
    turnId: res.turnId,
  };
}

export async function dismissLoopPause(sessionId: string): Promise<ChatSessionState> {
  return requestChat(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/dismiss-loop`,
    { method: "POST", body: JSON.stringify({}) },
  );
}

export async function fetchTerminals(workspaceId?: string): Promise<TerminalSessionSummary[]> {
  const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
  const res = await requestJson<{ terminals: TerminalSessionSummary[] }>(`/api/terminals${qs}`);
  return res.terminals;
}

export async function createTerminal(input: {
  sessionId: string;
  workspaceId: string;
  cols?: number;
  rows?: number;
}): Promise<TerminalSessionSummary> {
  const res = await requestJson<{ terminal: TerminalSessionSummary }>("/api/terminals", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return res.terminal;
}

export async function deleteTerminal(terminalId: string): Promise<boolean> {
  const res = await requestJson<{ deleted: boolean }>(
    `/api/terminals/${encodeURIComponent(terminalId)}`,
    { method: "DELETE" },
  );
  return res.deleted;
}

/**
 * A terminal has one size, that of the client in use. Whether that is this client, another one, or
 * none. An older daemon says nothing: there the last client to resize sets the size.
 */
export type TerminalSizeOwner = "mine" | "other" | "free";

export type TerminalWsEvent =
  | {
      type: "terminal_snapshot";
      terminalId: string;
      data: string;
      status: "running" | "exited";
      exitCode?: number | null;
      cols?: number;
      rows?: number;
      size?: TerminalSizeOwner;
    }
  | { type: "terminal_size"; terminalId: string; cols: number; rows: number; size: TerminalSizeOwner }
  /** `replay` marks the rest of a snapshot that was sent in pieces. */
  | { type: "terminal_output"; terminalId: string; data: string; replay?: boolean }
  | { type: "terminal_exit"; terminalId: string; exitCode: number | null; signal?: number };

export async function fetchDaemonConfig(): Promise<RedactedDaemonConfig> {
  const res = await requestJson<{ config: RedactedDaemonConfig }>("/api/config");
  return res.config;
}

export async function patchDaemonConfig(
  patch: DaemonConfigPatch,
): Promise<RedactedDaemonConfig> {
  const res = await requestJson<{ config: RedactedDaemonConfig }>("/api/config", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  return res.config;
}

export async function revealProviderEnv(
  provider: ChatSessionProvider,
  key: string,
): Promise<string> {
  const res = await requestJson<{ value: string }>("/api/config/reveal-env", {
    method: "POST",
    body: JSON.stringify({ provider, key }),
  });
  return res.value;
}

export function fetchProviders(refresh = false): Promise<ProviderCatalogSnapshot[]> {
  return requestProviders(`/api/providers${refresh ? "?refresh=1" : ""}`);
}

export function refreshProviders(): Promise<ProviderCatalogSnapshot[]> {
  return requestProviders("/api/providers/refresh", { method: "POST" });
}

export async function fetchAgentProfiles(): Promise<AgentProfile[]> {
  const res = await requestJson<{ profiles: AgentProfile[] }>("/api/profiles");
  return res.profiles;
}

export async function upsertAgentProfile(profile: AgentProfile): Promise<AgentProfile> {
  const res = await requestJson<{ profile: AgentProfile }>(
    `/api/profiles/${encodeURIComponent(profile.id)}`,
    {
      method: "PUT",
      body: JSON.stringify(profile),
    },
  );
  return res.profile;
}

export async function deleteAgentProfile(profileId: string): Promise<void> {
  await requestJson<{ deleted: boolean }>(
    `/api/profiles/${encodeURIComponent(profileId)}`,
    { method: "DELETE" },
  );
}

export async function fetchSidebarState(): Promise<SidebarState> {
  return requestJson<SidebarState>("/api/sidebar");
}

export async function patchSidebarState(patch: SidebarStatePatch): Promise<SidebarState> {
  return requestJson<SidebarState>("/api/sidebar", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function fetchRelayStatus(): Promise<{
  status: RelayStatusSnapshot;
  pairedDevices: PairedDevice[];
}> {
  return requestJson<{ status: RelayStatusSnapshot; pairedDevices: PairedDevice[] }>(
    "/api/relay/status",
  );
}

export async function reconnectRelay(): Promise<RelayStatusSnapshot> {
  const res = await requestJson<{ status: RelayStatusSnapshot }>("/api/relay/reconnect", {
    method: "POST",
  });
  return res.status;
}

export async function rotateRelayRoute(): Promise<{
  status: RelayStatusSnapshot;
  pairedDevices: PairedDevice[];
}> {
  return requestJson<{ status: RelayStatusSnapshot; pairedDevices: PairedDevice[] }>(
    "/api/relay/rotate-route",
    { method: "POST" },
  );
}

export function createPairingOffer(options?: {
  rotate?: boolean;
  ttlMs?: number;
}): Promise<PairingOfferResponse> {
  return requestJson<PairingOfferResponse>("/api/pairing/offer", {
    method: "POST",
    body: JSON.stringify(options ?? {}),
  });
}

export async function revokePairedDevice(deviceId: string): Promise<void> {
  await requestJson<{ revoked: boolean }>(
    `/api/pairing/devices/${encodeURIComponent(deviceId)}`,
    { method: "DELETE" },
  );
}

function accountPath(provider: ProviderId, accountId: string): string {
  return `/api/accounts/${provider}/${encodeURIComponent(accountId)}`;
}

function onboardingPath(sessionId: string, action: "input" | "cancel"): string {
  return `/api/accounts/onboarding/${encodeURIComponent(sessionId)}/${action}`;
}

export const accountsApi: AccountsApi = {
  fetchAccounts: () => requestJson<AccountsSnapshotResponse>("/api/accounts"),
  async discoverDefaultAccounts(provider) {
    const res = await requestJson<{ accounts: AccountsState }>("/api/accounts/discover", {
      method: "POST",
      // The user asked for this scan, so it may bring back a default login they unlinked before.
      body: JSON.stringify({ providers: [provider], forceRelink: true }),
    });
    return res.accounts;
  },
  async updatePolicy(provider, patch) {
    const res = await requestJson<{ accounts: AccountsState }>(
      `/api/accounts/${provider}/policy`,
      { method: "PATCH", body: JSON.stringify(patch) },
    );
    return res.accounts;
  },
  async reorderAccounts(provider, accountIds) {
    const res = await requestJson<{ accounts: AccountsState }>(`/api/accounts/${provider}/order`, {
      method: "PUT",
      body: JSON.stringify({ accountIds }),
    });
    return res.accounts;
  },
  async setWorkspaceAccountOrder(provider, workspaceKey, accountIds) {
    const res = await requestJson<{ accounts: AccountsState }>(
      `/api/accounts/${provider}/workspace-orders`,
      {
        method: "PUT",
        body: JSON.stringify({ workspaceKey, accountIds }),
      },
    );
    return res.accounts;
  },
  async clearWorkspaceAccountOrder(provider, workspaceKey) {
    const res = await requestJson<{ accounts: AccountsState }>(
      `/api/accounts/${provider}/workspace-orders?workspaceKey=${encodeURIComponent(workspaceKey)}`,
      { method: "DELETE" },
    );
    return res.accounts;
  },
  async updateAccount(provider, accountId, patch) {
    const res = await requestJson<{ account: ProviderAccount }>(accountPath(provider, accountId), {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    return res.account;
  },
  async resetCooldown(provider, accountId) {
    const res = await requestJson<{ account: ProviderAccount }>(
      `${accountPath(provider, accountId)}/reset-cooldown`,
      { method: "POST" },
    ).catch((err: unknown) => {
      // `fetch` rejects with a TypeError whose text differs by browser, e.g. "Failed to fetch".
      throw err instanceof TypeError ? new Error("the daemon did not respond") : err;
    });
    return res.account;
  },
  removeAccount: (provider, accountId) =>
    requestJson<RemoveProviderAccountResponse>(accountPath(provider, accountId), {
      method: "DELETE",
    }),
  async startOnboarding(input) {
    const res = await requestJson<{ session: AccountOnboardingSession }>(
      "/api/accounts/onboarding",
      { method: "POST", body: JSON.stringify(input) },
    );
    return res.session;
  },
  async startReauth(provider, accountId) {
    const res = await requestJson<{ session: AccountOnboardingSession }>(
      `${accountPath(provider, accountId)}/reauth`,
      { method: "POST", body: "{}" },
    );
    return res.session;
  },
  async submitOnboardingInput(sessionId, input) {
    const res = await requestJson<{ session: AccountOnboardingSession }>(
      onboardingPath(sessionId, "input"),
      { method: "POST", body: JSON.stringify({ input }) },
    );
    return res.session;
  },
  async cancelOnboarding(sessionId) {
    const res = await requestJson<{ session: AccountOnboardingSession }>(
      onboardingPath(sessionId, "cancel"),
      { method: "POST" },
    );
    return res.session;
  },
};

export interface DaemonWsCallbacks {
  onStatusChange: (connected: boolean) => void;
  onConnectionPhaseChange?: (phase: RemoteConnectionPhase) => void;
  onSessionsSnapshot: (snapshot: {
    daemonBootId?: string;
    isHello?: boolean;
    workspaces: WorkspaceRecord[];
    /** The whole list, or its first part when `nextSessions` is set. */
    importedSessions?: ImportedSessionRecord[];
    nextSessions?: RemoteSessionCursor | null;
    /** Instead of the list: what changed in it, or that it has to be read again. */
    changedSessions?: ImportedSessionRecord[];
    sessionsChanged?: boolean;
    /** The list has no archived sessions. They are read when they are needed. */
    archivedLeftOut?: boolean;
    chatSessions?: ChatSessionState[];
    terminals?: TerminalSessionSummary[];
  }) => void;
  onChatDeleted?: (id: string) => void;
  onChatEvent?: (event: ChatWsEvent) => void;
  /** A paired Mac sent something about these chats that the app cannot show. */
  onUnreadableChats?: (sessionIds: string[]) => void;
  onTerminalsUpdated?: (terminals: TerminalSessionSummary[]) => void;
  onTerminalEvent?: (event: TerminalWsEvent) => void;
  onSidebarState?: (sidebarState: SidebarState) => void;
  /** A schedule changed, or the connection came back and may have missed a change. */
  onSchedulesUpdated?: () => void;
  /** A plugin changed, or the connection came back and may have missed a change. */
  onPluginsUpdated?: () => void;
  /** Something a plugin's daemon part published. */
  onPluginEvent?: (pluginId: string, name: string, payload: unknown) => void;
  onConfigUpdated?: (config: RedactedDaemonConfig) => void;
  onRelayStatusUpdated?: (relayStatus: RelayStatusSnapshot) => void;
  onPairedDevicesInit?: (devices: PairedDevice[]) => void;
  onPairedDevicesUpdated?: (devices: PairedDevice[]) => void;
  onAccountsHello?: (hello: AccountsSnapshotResponse) => void;
  onAccountsUpdated?: (accounts: AccountsState) => void;
  onAccountAuthUpdated?: (session: AccountOnboardingSession) => void;
}

export interface DaemonWsClient {
  send(message: WsClientMessage): boolean;
  close(): void;
}

export function connectDaemonWs(callbacks: DaemonWsCallbacks): DaemonWsClient {
  let closed = false;
  let socket: WebSocket | null = null;
  let retryTimer: number | null = null;
  let retryDelayMs = 1000;

  const stopLocalSocket = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (socket) {
      const s = socket;
      socket = null;
      s.close();
    }
  };

  const scheduleReconnect = () => {
    if (closed || retryTimer !== null || sharedRemoteClient.isRemoteMode()) return;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      retryDelayMs = Math.min(retryDelayMs * 2, 10_000);
      connectLocal();
    }, retryDelayMs);
  };

  /** Handles one daemon message, from the local socket or a paired Mac. */
  const dispatch = (msg: Record<string, unknown>) => {
    observeForeground(msg);
    const type = msg["type"];
    if (type === "hello" || type === "schedules_updated") callbacks.onSchedulesUpdated?.();
    if (type === "hello" || type === "plugins_updated") callbacks.onPluginsUpdated?.();
    if (type === "plugin_event" && typeof msg["pluginId"] === "string" && typeof msg["name"] === "string") {
      callbacks.onPluginEvent?.(msg["pluginId"], msg["name"], msg["payload"]);
    }
    if (
      (type === "hello" || type === "sidebar_state_updated") &&
      msg["sidebarState"] &&
      typeof msg["sidebarState"] === "object"
    ) {
      callbacks.onSidebarState?.(msg["sidebarState"] as SidebarState);
    }
    if (type === "config_updated" && msg["config"] && typeof msg["config"] === "object") {
      callbacks.onConfigUpdated?.(msg["config"] as RedactedDaemonConfig);
    }
    if (
      type === "relay_status_updated" &&
      msg["relayStatus"] &&
      typeof msg["relayStatus"] === "object"
    ) {
      callbacks.onRelayStatusUpdated?.(msg["relayStatus"] as RelayStatusSnapshot);
    }
    // Runs before the hello branch below, which returns early.
    if (Array.isArray(msg["pairedDevices"])) {
      const devices = msg["pairedDevices"] as PairedDevice[];
      if (type === "hello") callbacks.onPairedDevicesInit?.(devices);
      if (type === "paired_devices_updated") callbacks.onPairedDevicesUpdated?.(devices);
    }
    if (
      type === "hello" &&
      msg["accounts"] &&
      typeof msg["accounts"] === "object" &&
      Array.isArray(msg["onboardingSessions"])
    ) {
      callbacks.onAccountsHello?.(msg as unknown as AccountsSnapshotResponse);
    }
    if (type === "accounts_updated" && msg["accounts"] && typeof msg["accounts"] === "object") {
      callbacks.onAccountsUpdated?.(msg["accounts"] as AccountsState);
      return;
    }
    if (type === "account_auth_updated" && msg["session"] && typeof msg["session"] === "object") {
      callbacks.onAccountAuthUpdated?.(msg["session"] as AccountOnboardingSession);
      return;
    }
    if (
      (type === "hello" || type === "sessions_updated") &&
      Array.isArray(msg["workspaces"]) &&
      (Array.isArray(msg["importedSessions"]) ||
        Array.isArray(msg["changedSessions"]) ||
        msg["sessionsChanged"] === true)
    ) {
      callbacks.onSessionsSnapshot({
        daemonBootId:
          typeof msg["daemonBootId"] === "string" ? msg["daemonBootId"] : undefined,
        isHello: type === "hello",
        workspaces: msg["workspaces"] as WorkspaceRecord[],
        importedSessions: msg["importedSessions"] as ImportedSessionRecord[] | undefined,
        nextSessions: msg["nextSessions"] as RemoteSessionCursor | null | undefined,
        changedSessions: msg["changedSessions"] as ImportedSessionRecord[] | undefined,
        sessionsChanged: msg["sessionsChanged"] === true,
        archivedLeftOut: msg["archivedLeftOut"] === true,
        chatSessions: Array.isArray(msg["chatSessions"])
          ? (msg["chatSessions"] as ChatSessionState[])
          : undefined,
        terminals: Array.isArray(msg["terminals"])
          ? (msg["terminals"] as TerminalSessionSummary[])
          : undefined,
      });
      return;
    }
    if (type === "chat_session_deleted" && typeof msg["sessionId"] === "string") {
      callbacks.onChatDeleted?.(msg["sessionId"]);
      return;
    }
    if (type === "terminals_updated" && Array.isArray(msg["terminals"])) {
      callbacks.onTerminalsUpdated?.(msg["terminals"] as TerminalSessionSummary[]);
      return;
    }
    if (
      type === "terminal_snapshot" ||
      type === "terminal_output" ||
      type === "terminal_size" ||
      type === "terminal_exit"
    ) {
      callbacks.onTerminalEvent?.(msg as unknown as TerminalWsEvent);
      return;
    }
    if (
      type === "chat_session_updated" ||
      type === "chat_turn_delta" ||
      type === "chat_context_updated" ||
      type === "chat_tool_call" ||
      type === "chat_thought" ||
      type === "chat_plan" ||
      type === "chat_permission_requested" ||
      type === "chat_permission_resolved" ||
      type === "chat_loop_paused" ||
      type === "chat_loop_resolved" ||
      type === "chat_turn_finished"
    ) {
      callbacks.onChatEvent?.(msg as unknown as ChatWsEvent);
    }
  };

  const connectLocal = () => {
    if (closed || socket || sharedRemoteClient.isRemoteMode() || (desktopMac && activeComputer !== "local")) return;
    callbacks.onConnectionPhaseChange?.("connecting");
    try {
      socket = new WebSocket(getDaemonWsUrl());
    } catch {
      callbacks.onConnectionPhaseChange?.("offline");
      callbacks.onStatusChange(false);
      scheduleReconnect();
      return;
    }

    const current = socket;
    const frames = new ChatFrameReader();
    current.addEventListener("open", () => {
      if (socket !== current) return;
      callbacks.onConnectionPhaseChange?.("connected");
      callbacks.onStatusChange(true);
    });

    current.addEventListener("message", (event) => {
      if (socket !== current) return;
      try {
        const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        // Reset reconnect backoff only after hello arrives cleanly.
        if (msg["type"] === "hello") retryDelayMs = 1000;
        const frame = frames.read(msg);
        if (!frame) {
          // A fresh hello also reloads the open chat, including any missed stream.
          current.close();
          return;
        }
        dispatch(frame);
      } catch {
        // Ignore malformed WS payloads
      }
    });

    current.addEventListener("close", () => {
      if (socket !== current) return;
      socket = null;
      callbacks.onConnectionPhaseChange?.("offline");
      callbacks.onStatusChange(false);
      scheduleReconnect();
    });

    current.addEventListener("error", () => {
      if (socket !== current) return;
      callbacks.onConnectionPhaseChange?.("offline");
      callbacks.onStatusChange(false);
    });
  };

  // subscribe() reports the current host right away, which opens the first local socket.
  const unsubRemote = sharedRemoteClient.subscribe({
    onStatusChange: (connected) => {
      if (sharedRemoteClient.isRemoteMode()) {
        callbacks.onStatusChange(connected);
      }
    },
    onPhaseChange: (phase) => {
      if (sharedRemoteClient.isRemoteMode() || phase === "offline") {
        callbacks.onConnectionPhaseChange?.(phase);
      }
    },
    onDaemonMessage: (message) => {
      if (!sharedRemoteClient.isRemoteMode()) return;
      const checked = checkRemoteMessage(message);
      if (checked.message) dispatch(checked.message);
      if (checked.unreadable.length > 0) callbacks.onUnreadableChats?.(checked.unreadable);
    },
    onHostChange: (host) => {
      if (closed) return;
      if (host) {
        stopLocalSocket();
      } else {
        retryDelayMs = 1000;
        connectLocal();
      }
    },
  });

  return {
    send(message: WsClientMessage): boolean {
      if (sharedRemoteClient.isRemoteMode()) return sharedRemoteClient.send(message);
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        return false;
      }
      socket.send(JSON.stringify(message));
      return true;
    },
    close() {
      closed = true;
      unsubRemote();
      stopLocalSocket();
    },
  };
}

export function archiveChatSession(id: string): Promise<ChatSessionState> {
  return requestChat(`/api/chat/sessions/${encodeURIComponent(id)}/archive`, { method: "POST" });
}

/** A chat that was archived, such as a finished schedule run, takes turns again. */
export async function restoreChatSession(sessionId: string): Promise<ChatSessionState> {
  const path = `/api/chat/sessions/${encodeURIComponent(sessionId)}/unarchive`;
  return requestChat(path, { method: "POST" });
}

const schedulePath = (id: string) => `/api/schedules/${encodeURIComponent(id)}`;

export async function fetchSchedules(): Promise<ScheduleSummary[]> {
  return (await requestJson<{ schedules: ScheduleSummary[] }>("/api/schedules")).schedules;
}

export async function fetchSchedule(id: string): Promise<Schedule> {
  return (await requestJson<{ schedule: Schedule }>(schedulePath(id))).schedule;
}

export async function createSchedule(input: CreateScheduleRequest): Promise<Schedule> {
  const init = { method: "POST", body: JSON.stringify(input) };
  return (await requestJson<{ schedule: Schedule }>("/api/schedules", init)).schedule;
}

export async function updateSchedule(id: string, input: UpdateScheduleRequest): Promise<Schedule> {
  const init = { method: "PATCH", body: JSON.stringify(input) };
  return (await requestJson<{ schedule: Schedule }>(schedulePath(id), init)).schedule;
}

export async function actOnSchedule(
  id: string,
  action: "pause" | "resume" | "run" | "cancel",
): Promise<Schedule> {
  const path = `${schedulePath(id)}/${action}`;
  return (await requestJson<{ schedule: Schedule }>(path, { method: "POST" })).schedule;
}

export async function deleteSchedule(id: string): Promise<void> {
  await requestJson<unknown>(schedulePath(id), { method: "DELETE" });
}

export function fetchLoginItem(): Promise<LoginItemStatus> {
  return requestJson<LoginItemStatus>("/api/login-item");
}

export function sendTestNotification(): Promise<NotificationDelivery> {
  // The daemon waits up to five seconds for macOS to answer.
  return requestJson<NotificationDelivery>("/api/notifications/test", { method: "POST" }, 15_000);
}

/** Paired phones and their notification preferences, managed from this Mac. */
export function fetchPairedPhoneNotifications(): Promise<{ phones: PairedPhoneNotification[] }> {
  return requestJson<{ phones: PairedPhoneNotification[] }>("/api/notifications/phones");
}

export function patchPairedPhoneNotifications(
  deviceId: string,
  patch: PushPreferencesPatch,
): Promise<{ deviceId: string; preferences: PhoneNotificationPreferences }> {
  return requestJson<{ deviceId: string; preferences: PhoneNotificationPreferences }>(
    `/api/notifications/phones/${encodeURIComponent(deviceId)}`,
    { method: "PATCH", body: JSON.stringify(patch) },
  );
}

/** This phone's own notifications, which the paired Mac keeps. */
export function requestPhoneNotifications(
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const init = { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
  // The Mac tries the push service a few times before it answers.
  return requestJson<unknown>(path, init, 45_000);
}

export function setLoginItem(openAtLogin: boolean): Promise<LoginItemStatus> {
  const init = { method: "PUT", body: JSON.stringify({ openAtLogin }) };
  return requestJson<LoginItemStatus>("/api/login-item", init);
}

/** A download, its build commands and the start of a plugin can take this long. */
const PLUGIN_INSTALL_TIMEOUT_MS = 15 * 60_000;
/** Longer than a plugin is given to start or to stop. */
const PLUGIN_CHANGE_TIMEOUT_MS = 90_000;

const pluginPath = (id: string, action = "") => `/api/plugins/${encodeURIComponent(id)}${action}`;
const sending = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

export function fetchPlugins(): Promise<PluginList> {
  return requestJson<PluginList>("/api/plugins");
}

const marketplacePath = "/api/plugins/marketplace";

export async function fetchMarketplace() {
  let response = await requestJson<unknown>(marketplacePath);
  let text = "";
  while (response && typeof response === "object" && "chunk" in response) {
    const { chunk, next } = response as { chunk: unknown; next: unknown };
    if (typeof chunk !== "string" || !chunk.length) throw new Error("Invalid marketplace page.");
    text += chunk;
    if (next === null) {
      response = JSON.parse(text);
      break;
    }
    if (typeof next !== "string" || !/^[a-f0-9]{64}\/\d{1,10}$/.test(next) ||
        Number(next.split("/")[1]) !== text.length) throw new Error("Invalid marketplace cursor.");
    response = await requestJson<unknown>(marketplacePath + "/page/" + next);
  }
  const catalog = MarketCatalogSchema.safeParse(response);
  if (!catalog.success) throw new Error("The marketplace returned an invalid catalog.");
  const { entries, blocked } = catalog.data;
  return entries.filter(entry => !blocked.some(b => b.id === entry.id && b.commit === entry.commit));
}

/** Use the exact revision and setup commands that the person reviewed. */
export async function installMarketplacePlugin(id: string, commit: string, autoUpdate: boolean) {
  const { plugin } = await requestJson<{ plugin: PluginSummary }>(
    marketplacePath + "/install",
    sending("POST", { id, commit, turnOn: true, autoUpdate }),
    PLUGIN_INSTALL_TIMEOUT_MS,
  );
  return plugin;
}

export async function setPluginAutoUpdate(id: string, autoUpdate: boolean) {
  const { plugin } = await requestJson<{ plugin: PluginSummary }>(
    marketplacePath + "/auto-update",
    sending("PUT", { id, autoUpdate }),
    PLUGIN_CHANGE_TIMEOUT_MS,
  );
  return plugin;
}

/** Installs a plugin and turns plugins on: the person has just confirmed running it. */
export async function installPlugin(source: string): Promise<PluginSummary> {
  const res = await requestJson<{ plugin: PluginSummary }>(
    "/api/plugins",
    sending("POST", { source, turnOn: true }),
    PLUGIN_INSTALL_TIMEOUT_MS,
  );
  return res.plugin;
}

export function setPluginsEnabled(enabled: boolean): Promise<PluginList> {
  return requestJson<PluginList>(
    "/api/plugins/enabled",
    sending("PUT", { enabled }),
    PLUGIN_CHANGE_TIMEOUT_MS,
  );
}

export async function actOnPlugin(id: string, action: "enable" | "disable" | "reload"): Promise<void> {
  await requestJson(pluginPath(id, `/${action}`), sending("POST"), PLUGIN_CHANGE_TIMEOUT_MS);
}

export async function removePlugin(id: string): Promise<void> {
  await requestJson(pluginPath(id), sending("DELETE"), PLUGIN_CHANGE_TIMEOUT_MS);
}

export function checkPluginUpdate(id: string): Promise<PluginUpdateCheck> {
  return requestJson<PluginUpdateCheck>(
    pluginPath(id, "/update-check"),
    sending("POST"),
    PLUGIN_CHANGE_TIMEOUT_MS,
  );
}

export async function applyPluginUpdate(id: string, commit: string): Promise<void> {
  await requestJson(pluginPath(id, "/update"), sending("POST", { commit }), PLUGIN_INSTALL_TIMEOUT_MS);
}

export async function fetchPluginAppSlice(id: string, hash: string, offset: number): Promise<string> {
  const res = await requestJson<{ data: string }>(pluginPath(id, `/app/${hash}/${offset}`));
  return res.data;
}

/** A call from a plugin's app part to its daemon part. */
export async function requestPlugin(id: string, name: string, input: unknown): Promise<unknown> {
  const res = await requestJson<{ output: unknown }>(
    pluginPath(id, `/requests/${encodeURIComponent(name)}`),
    sending("POST", { input }),
    PLUGIN_CHANGE_TIMEOUT_MS,
  );
  return res.output;
}

export async function fetchPluginLogs(id: string): Promise<PluginLogEntry[]> {
  const res = await requestJson<{ entries: PluginLogEntry[] }>(pluginPath(id, "/logs"));
  return res.entries;
}

export function renameChatSession(id: string, title: string): Promise<ChatSessionState> {
  return requestChat(`/api/chat/sessions/${encodeURIComponent(id)}/title`, {
    method: "POST",
    body: JSON.stringify({ title }),
  });
}

export function updateSessionGoal(
  id: string,
  body: UpdateSessionGoalRequest,
): Promise<ChatSessionState> {
  return requestChat(`/api/chat/sessions/${encodeURIComponent(id)}/goal`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export function moveChatSession(id: string, projectId: string | null, revision: number): Promise<ChatSessionState> {
  return requestChat(`/api/chat/sessions/${encodeURIComponent(id)}/move`, {
    method: "POST",
    body: JSON.stringify({ projectId, revision }),
  });
}

function deletionPath(id: string) {
  return `/api/chat/sessions/${encodeURIComponent(id)}/delete`;
}

export async function deletionFolder(id: string): Promise<string | null> {
  const { folder } = await requestJson<{ folder: unknown }>(deletionPath(id));
  return typeof folder === "string" ? folder : null;
}

export async function deleteChat(id: string, trash: boolean) {
  const result = await requestJson<unknown>(
    deletionPath(id), { method: "POST", body: JSON.stringify({ trash }) },
  );
  return DeleteChatResultSchema.parse(result).outcome;
}

export async function resumeInterruptedChat(sessionId: string): Promise<void> {
  await requestJson(`/api/chat/sessions/${encodeURIComponent(sessionId)}/resume-interrupted`, {
    method: "POST",
    body: "{}",
  });
}

export interface RemovalPreview {
  chats: number;
  running: number;
  remove: number;
  keep: number;
  token: string;
}

function archiveRequest<T = { ok: true }>(action: string, body: object) {
  return requestJson<T>(`/api/archive/${action}`, { method: "POST", body: JSON.stringify(body) });
}

export type ArchiveTreePreview = Pick<RemovalPreview, "chats" | "running" | "token">;
export const previewArchiveTree = (sessionId: string) =>
  archiveRequest<{ tree: ArchiveTreePreview | null }>("tree-preview", { sessionId });
export const archiveTree = (sessionId: string, token: string) =>
  archiveRequest<{ undo: string }>("tree", { sessionId, token });
export const undoArchiveTree = (token: string) =>
  archiveRequest("tree-undo", { token });

export const previewRemoval = (workspaceIds: string[]) =>
  archiveRequest<RemovalPreview>("preview", { workspaceIds });
export const removeProject = (workspaceIds: string[], token: string) =>
  archiveRequest("remove", { workspaceIds, token });
export const archiveChat = (sessionId: string, stop: boolean) =>
  archiveRequest("chat", { sessionId, stop });
export const restoreArchivedChat = (sessionId: string) =>
  archiveRequest("restore", { sessionId });

export function browseFolders(path?: string, offset = 0) {
  const params = new URLSearchParams({ offset: String(offset) });
  if (path) params.set("path", path);
  return requestJson<FolderListing>(`/api/folders?${params}`);
}

export type SuggestionTarget = string | { workspaceId: string | null };

export async function promptSuggestions(
  target: SuggestionTarget, provider: ChatSessionProvider, kind: "slash" | "file", q: string,
) {
  const query = new URLSearchParams({ provider, kind, q });
  if (typeof target === "string") {
    const response = await requestJson<{ items: PromptSuggestion[] }>(
      `/api/chat/sessions/${encodeURIComponent(target)}/suggestions?${query}`,
    );
    return response.items;
  }
  if (target.workspaceId) query.set("workspaceId", target.workspaceId);
  const response = await requestJson<{ items: PromptSuggestion[] }>(`/api/suggestions?${query}`);
  return response.items;
}

export interface ArchivedWorkspace {
  id: string;
  name: string;
  archivedAt: string;
  sessionIds: string[];
}

export async function fetchArchivedWorkspaces() {
  return (await requestJson<{ workspaces: ArchivedWorkspace[] }>("/api/archived-workspaces")).workspaces;
}

export function restoreWorkspace(id: string, folderOnly = false) {
  const action = folderOnly ? "restore-folder" : "restore";
  return requestJson(`${workspacePath(id)}/${action}`, { method: "POST", body: "{}" }, 120_000);
}

export function searchMessages(query:string,order:import("@gomsoon/protocol").SearchOrder,limit:number,project:string){
  return requestJson<import("@gomsoon/protocol").MessageResults>("/api/chat/search",{
    method:"POST",body:JSON.stringify({query,order,limit,project})
  });
}

const replyVersions = new WeakMap<Blob,string>();
export function replyVersion(file: Blob) {
  return replyVersions.get(file);
}

/** A reply document is fetched on demand, never embedded in the chat snapshot. */
export async function fetchReplyFile(sessionId: string, messageId: string, path: string, signal: AbortSignal) {
  const host = getActiveRemoteHost()?.deviceId;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let version: string | undefined;
  let offset = 0;
  for (;;) {
    signal.throwIfAborted();
    if (host !== getActiveRemoteHost()?.deviceId) throw new Error("Host disconnected");
    const chunk = await requestJson<{data: string; mime: string; size: number; version: string}>(
      `/api/chat/sessions/${encodeURIComponent(sessionId)}/reply-file`,
      { method: "POST", body: JSON.stringify({ messageId, path, offset }) },
      offset === 0 && isOfficeFilePath(path) ? 45_000 : undefined,
    );
    signal.throwIfAborted();
    if (version && version !== chunk.version) throw new Error("File changed");
    version = chunk.version;
    const bytes = Uint8Array.from(atob(chunk.data), c => c.charCodeAt(0));
    parts.push(bytes);
    offset += bytes.length;
    if (offset === chunk.size) {
      const file = new Blob(parts, { type: chunk.mime });
      replyVersions.set(file, chunk.version);
      return file;
    }
    if (!bytes.length || offset > chunk.size) throw new Error("Incomplete document");
  }
}

export function fetchActivity() {
  return requestJson<{groups: import("@gomsoon/protocol").ActivityGroup[]; partial: boolean}>("/api/activity", {}, 5000);
}
