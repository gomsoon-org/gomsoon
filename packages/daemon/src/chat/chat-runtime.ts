import { isDeepStrictEqual } from "node:util";
import { cp } from "node:fs/promises";
import { ForkError, forkHistory, forkPreview, forkWorkspaceId, headAt } from "./fork.js";
import type { ForkRequest, ForkPreview, OpenSideChatRequest } from "@gomsoon/protocol";
import { z } from "zod";
import { TurnActivity } from "./activity.js";
import { acpEffort } from "../providers/gemini.js";
import { acpUsage, claudeUsage, codexUsage, ContextDefaultSchema, supportsAgyWindow, type ContextDefault } from "./context.js";
import { legacyHandoff, nextChatTitle, transferPrefix } from "./handoff.js";
import { applyRewind, journal, prepareRewind, recoverClaudeAnchors, recoverCodexAnchors, recordAnchor, refreshControls, restoreJournal, type Anchor } from "./rewind.js";
import { asksForReply } from "./reply-status.js";
import {
  SandboxInitError,
  prepareSandboxedSpawn,
  type PrepareSandboxedSpawnInput,
} from "../sandbox/os-sandbox.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ACCESS_RANK,
  ActivityDisplaySchema,
  FollowUpSettingsSchema,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type FollowUpAction,
  ChatSessionStateSchema,
  OriginalChatFolderSchema,
  accountOrderScopeId,
  privateWorkspaceId,
  type AccountSwitchedNotice,
  type AccountSwitchedWsEvent,
  type RewindChatRequest,
  type ChatMessage,
  type ChatPlan,
  type ChatPlanEntry,
  type ChatSessionProvider,
  type ChatSessionState,
  type ChatThought,
  type ChatToolCall,
  type ChatToolKind,
  type ContinuityMode,
  type CreateChatSessionRequest,
  type DeleteChatResult,
  type MoveChatSessionRequest,
  type DaemonConfig,
  type ImportedSessionRecord,
  type LoopPauseState,
  type PermissionDecision,
  type PermissionMode,
  type SandboxMode,
  resolveSandboxMode,
  accessModesFor,
  defaultMode,
  isBuiltinProvider,
  supportedMode,
  type UpdateChatSettingsRequest,
  type PermissionRequest,
  type ProviderId,
  type QuotaWaitCancelReason,
  type QuotaWaitCancelledWsEvent,
  type QuotaWaitResumedWsEvent,
  type QuotaWaitStartedWsEvent,
  type SendTurnRequest,
  type SessionGoalState,
  type SessionTranscript,
  type UpdateSessionGoalRequest,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import { allocatePrivateFolder, isPrivateWorkspace, ownsPrivateWorkspace, overlapsFolder, verifiedOriginal, verifyPrivateFolder } from "./private-folder.js";
import {
  acpMcpServers,
  AGENT_TOOLS_SERVER,
  acpRequestedMcpServer,
  claudeMcpArgs,
  codexExecArgs,
  codexThreadConfig,
  readUserClaudeMcpServers,
  withConfirmEnv,
  withSessionEnv,
  withToolToken,
  type AgentToolsConnection,
} from "../agent-tools/launch.js";
import {
  ConfirmSocketServer,
  type ConfirmTurnBinding,
  type ExternalConfirmationRequest,
} from "./confirm-socket.js";
import type { ToolCaller } from "../agent-tools/registry.js";
import { legacyPrompt, migrateTitles } from "./title-migration.js";
import { fileStamp, readSummaryCache, removeSummaryCache, writeSummaryCache } from "./archive-cache.js";
import { cleanTitle, taskText, type generateNames, type NamingLaunch, type StartBranchNaming } from "./branch-name.js";
import {
  evaluateHostPermissionRules,
  hasRestrictiveHostRules,
} from "../safety/permission-rules.js";
import {
  invokeBuiltInReviewerCli,
  reviewPermissionRequest,
  type AutoReviewInvoker,
} from "../safety/auto-reviewer.js";
import { LoopGuardTracker } from "../safety/loop-guard.js";
import { nestedRepositories } from "../worktrees/inspect.js";
import { describeGit } from "../worktrees/describe.js";
import {
  buildProviderHandoff,
  buildStructuredContextHandoff,
  classifyProviderError,
  findClaudeSessionJsonl,
  isClaudeBinaryMarkedUnsafeForForkResume,
  isValidNativeSessionId,
  markClaudeBinaryUnsafeForForkResume,
  ModelNotOnAccountError,
  ProviderTurnFailure,
  readResetsAt,
  redactOnboardingText,
  snapshotDirectoryState,
  snapshotsEqual,
  stageClaudeForkSourceJsonl,
  sweepStaleHandoffFiles,
  TurnRouter,
  type AccountManager,
  type ClaudeFailureDetails,
  type CodexFailureDetails,
  type DirectorySnapshot,
  type GeminiFailureDetails,
  type TurnRouterOptions,
} from "../accounts/index.js";
import { AgyQuotaError, AgyQuotaGate, runAntigravityTurn } from "./antigravity-turn.js";
import { runPiTurn } from "../providers/pi.js";
import { runMuseTurn } from "../providers/muse.js";
import {
  MISTRAL_VIBE_ID,
  MISTRAL_VIBE_INSTALL_HINT,
  MISTRAL_VIBE_NAME,
  mapMistralVibeError,
} from "../providers/mistral-vibe.js";
import {
  COPILOT_ALLOW_ALL_CONFIG_ID,
  COPILOT_ALLOW_ALL_OFF,
  COPILOT_ALLOW_ALL_ON,
  COPILOT_PROVIDER_ID,
  COPILOT_SIGNED_OUT_MESSAGE,
  isCopilotAuthError,
  resolveCopilotAcpModeId,
} from "../providers/copilot.js";
import {
  HOPLITE_INSTALL_HINT,
  HOPLITE_NAME,
  HOPLITE_SIGN_IN_HINT,
  HOPLITE_THREAD_NOT_FOUND,
  HOPLITE_TRANSPORT,
  HopliteReplay,
  type HopliteThread,
  hopliteExitReason,
  hopliteQuestion,
  hopliteRunEnd,
  hopliteRunFailure,
  hopliteThread,
  watchHopliteSignIn,
} from "../providers/hoplite.js";
import { OMP_ID, OMP_INSTALL } from "../providers/omp.js";
import { FX_AUTH_REQUIRED, FX_ID, findFxAgent, isFxSessionBusy } from "../providers/fx.js";
import {
  isOpenCodeSignedOut,
  mapOpenCodeError,
  OPENCODE_ID,
  OPENCODE_MISSING_MESSAGE,
  OPENCODE_NAME,
  OPENCODE_START_TIMEOUT_MESSAGE,
  OPENCODE_START_TIMEOUT_MS,
  openCodeAgent,
  openCodeAgentFor,
  openCodePrompt,
} from "../providers/opencode.js";
import { agyAcpArgs, agyBaseModel, agyModelId, agyTurnEnv } from "../providers/antigravity.js";
import { stripUserRequestWrapper } from "../sessions/antigravity-scanner.js";
import {
  acpAcceptsDirectories,
  acpPrompt,
  claudeContent,
  codexInput,
  directoryArgs,
  imageArgs,
  imageBlocks,
  toChatAttachment,
  turnAttachments,
  withAttachedFiles,
  withAttachmentPaths,
  type TurnAttachments,
} from "../attachments/prompt.js";
import {
  AttachmentStore,
  type AttachmentHold,
  type StoredAttachment,
} from "../attachments/store.js";
import {
  collectAllSecretValues,
  collectProviderSecretValues,
  createProviderEnv,
  isRecord,
  resolveExecutablePath,
  resolveProviderCommand,
} from "../providers/launch-config.js";
import { hasChildExited } from "../providers/ndjson-rpc.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { ProviderAccountLaunchOverride } from "../providers/types.js";
import { isPathInsideDir } from "../sessions/path-utils.js";

const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
const MAX_TOOL_TEXT_CHARS = 8_000;
const INTERRUPT_GRACE_MS = 180;
const CANCEL_GRACE_MS = 500;
/** How long a stop may take to reach a run in the cloud. The app gives a closing daemon 3.5 s. */
const REMOTE_STOP_MS = 5_000;
const REMOTE_STOP_ON_EXIT_MS = 1_500;
const EXIT_DRAIN_MS = 350;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const CODEX_TOOL_ITEM_TYPES = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "webSearch",
]);

function classifyToolKind(name: string, rawKind?: string): ChatToolKind {
  const rk = rawKind?.trim().toLowerCase();
  if (rk === "execute") return "command";
  if (rk === "read") return "read";
  if (rk === "edit" || rk === "delete" || rk === "move") return "edit";
  if (rk === "search" || rk === "fetch") return "search";
  const n = name.trim().toLowerCase();
  if (/^(command|commandexecution|command_execution|bash|shell|exec_command|run_command|terminal)$/i.test(n)) {
    return "command";
  }
  if (/^(read|read_file|view_file|view_file_outline|view_code_item|read_resource|list_dir|find_by_name|ls)$/i.test(n)) {
    return "read";
  }
  if (/^(edit|edit_file|write|write_file|write_to_file|multi_edit|replace_file_content|multi_replace_file_content|filechange|file_change|notebookedit|apply_patch)$/i.test(n)) {
    return "edit";
  }
  if (/search|grep|glob|websearch|web_search|webfetch|web_fetch|fetch/i.test(n)) {
    return "search";
  }
  if (/^(agent|task|invoke_subagent|subagent|swarm|run_workflow)$/i.test(n)) {
    return "subagent";
  }
  if (/^(update_steps|todowrite|todo_write|taskcreate|task_create|taskupdate|task_update|plan|update_plan)$/i.test(n)) {
    return "plan";
  }
  return "other";
}

function normalizePlanStatus(raw: unknown): ChatPlanEntry["status"] {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "in_progress" || s === "inprogress" || s === "running" || s === "active") return "in_progress";
  if (s === "completed" || s === "done" || s === "complete") return "completed";
  if (s === "failed" || s === "error") return "failed";
  if (s === "skipped" || s === "cancelled" || s === "canceled" || s === "deleted" || s === "removed") return "skipped";
  return "pending";
}

function extractPlanEntries(raw: unknown): ChatPlanEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const entries: ChatPlanEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const content =
      typeof item["content"] === "string"
        ? item["content"]
        : typeof item["title"] === "string"
          ? item["title"]
          : typeof item["step"] === "string"
            ? item["step"]
            : "";
    if (!content.trim()) continue;
    entries.push({
      content: content.trim(),
      status: normalizePlanStatus(item["status"]),
      ...(typeof item["priority"] === "string" ? { priority: item["priority"] } : {}),
    });
  }
  return entries.length > 0 ? entries : null;
}

const MAX_THOUGHT_CHARS = 16_000;

export type ChatRuntimeEvent =
  | { type: "chat_session_updated"; session: ChatSessionState }
  | {
      type: "chat_turn_delta";
      sessionId: string;
      turnId: string;
      messageId: string;
      delta: string;
      revision: number;
    }
  | {
      type: "chat_context_updated";
      sessionId: string;
      turnId: string;
      usage: NonNullable<ChatSessionState["contextUsage"]> | null;
      revision: number;
    }
  | {
      type: "chat_tool_call";
      sessionId: string;
      turnId: string;
      messageId: string;
      toolCall: ChatToolCall;
      revision: number;
    }
  | {
      type: "chat_thought";
      sessionId: string;
      turnId: string;
      messageId: string;
      thought: ChatThought;
      revision: number;
    }
  | {
      type: "chat_plan";
      sessionId: string;
      turnId: string;
      messageId: string;
      plan: ChatPlan;
      revision: number;
    }
  | { type: "chat_permission_requested"; permission: PermissionRequest; revision: number }
  | {
      type: "chat_permission_resolved";
      sessionId: string;
      permissionId: string;
      decision: PermissionDecision;
      revision: number;
    }
  | {
      type: "chat_loop_paused";
      sessionId: string;
      pause: LoopPauseState;
      revision: number;
    }
  | {
      type: "chat_loop_resolved";
      sessionId: string;
      pauseId: string;
      action: "resumed" | "dismissed";
      revision: number;
    }
  | {
      type: "chat_turn_finished";
      sessionId: string;
      turnId: string;
      status: "completed" | "cancelled" | "error";
      error?: string;
      revision: number;
    }
  | AccountSwitchedWsEvent
  | QuotaWaitStartedWsEvent
  | QuotaWaitCancelledWsEvent
  | QuotaWaitResumedWsEvent;

class ClaudeWriteIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeWriteIsolationError";
  }
}

export class ChatSessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Chat session not found: ${sessionId}`);
    this.name = "ChatSessionNotFoundError";
  }
}

export class ChatProviderUnavailableError extends Error {
  constructor(provider: ChatSessionProvider) {
    super(`Provider '${provider}' is unavailable. Restore it or select another provider.`);
    this.name = "ChatProviderUnavailableError";
  }
}

export class ChatRevisionConflictError extends Error {
  constructor(sessionId: string) {
    super(`Chat changed since the last read: ${sessionId}`);
    this.name = "ChatRevisionConflictError";
  }
}

export class ChatTurnConflictError extends Error {
  constructor(sessionId: string) {
    super(`A turn is already running for session: ${sessionId}`);
    this.name = "ChatTurnConflictError";
  }
}

/** A message asked for more access than the chat has, as from a device with an old view of it. */
export class ChatAccessChangedError extends Error {
  constructor(current: PermissionMode, requested: PermissionMode) {
    super(
      `This chat is in ${current} mode, so the message was not sent in ${requested} mode. Check the access mode and send again.`,
    );
    this.name = "ChatAccessChangedError";
  }
}

/** The chat runs on another provider or mode than the device that wrote the message saw. */
export class ChatMovedError extends ChatAccessChangedError {
  constructor(current: PermissionMode, requested: PermissionMode) {
    super(current, requested);
    this.message =
      "This chat was changed on another device, so the message was not sent. Check its AI and permission and send again.";
  }
}

/** A reply that is not finished keeps what it started with, so that is not changed under it. */
export class CommandChangedError extends Error {
  constructor(readonly commandVersion: string) {
    super("The agent command changed. Continue and share this chat with the new command?");
  }
}

export class ChatSettingsHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatSettingsHeldError";
  }
}

/** Answered like a conflict, but says why: nothing is running, the user stopped the message. */
export class ChatTurnStoppedError extends ChatTurnConflictError {
  constructor(sessionId: string) {
    super(sessionId);
    this.message = "The message was stopped before it was sent";
  }
}

export class PermissionNotFoundError extends Error {
  constructor(permissionId: string) {
    super(`Pending permission not found: ${permissionId}`);
    this.name = "PermissionNotFoundError";
  }
}

export class ChatSessionArchivedError extends Error {
  constructor(sessionId: string) {
    super(`Chat session is archived: ${sessionId}`);
    this.name = "ChatSessionArchivedError";
  }
}

/** Reported like an archived chat: it is about to be one. */
export class ChatFolderRemovingError extends ChatSessionArchivedError {
  constructor(sessionId: string) {
    super(sessionId);
    this.message = "This chat's folder is being removed";
  }
}

export class ChatWorkspaceNotFoundError extends Error {
  constructor(workspaceId: string) {
    super(`Workspace not found: ${workspaceId}`);
    this.name = "ChatWorkspaceNotFoundError";
  }
}

/** A shared project's work runs isolated, which nothing here does: it uses the host's own access. */
export class ChatSharedError extends Error {
  constructor() {
    super("This folder is part of a shared project, so personal chats cannot run in it.");
    this.name = "ChatSharedError";
  }
}

export class ChatDirectoryError extends Error {
  constructor(cause: unknown, message = "The private chat folder could not be created or verified") {
    super(message, { cause });
  }
}

export class ChatPromptBlockedError extends Error {
  constructor(message: string, readonly pluginId?: string) {
    super(message);
    this.name = "ChatPromptBlockedError";
  }
}

export interface ChatRuntimeOptions {
  isOnScreen?: (id: string) => boolean;
  documentsDir?: string;
  folderInUse?: (path: string) => boolean;
  moveToTrash?: (path: string) => void;
  hideImport?: (id: string) => void;
  homeDir: string;
  /** Which folders are shared (`shared`), and which also are about to be (`blocks`). */
  sharing?: {
    shared(folder: string): boolean;
    blocks(folder: string): boolean;
    allowsOwnerChat?(folder: string): boolean;
    trackOwnerChat?(folder: string, id: string): Promise<void>;
  };
  getConfig: () => DaemonConfig;
  baseEnv?: NodeJS.ProcessEnv;
  accountManager?: AccountManager;
  providerRegistry?: Pick<ProviderRegistry, "has" | "source" | "buildLaunchSpec" | "turnHandler" | "commandVersion" | "customSecrets">;
  turnRouterOptions?: Omit<TurnRouterOptions, "accountStore">;
  /** See `ProviderRegistry.modelsWithout`. Without it no account is checked. */
  supportsSpeed?: ProviderRegistry["supportsSpeed"];
  modelsWithout?: ProviderRegistry["modelsWithout"];
  createChatWorktree?: (workspaceId: string) => Promise<WorkspaceRecord>;
  generateNames?: typeof generateNames;
  /** Optional custom invoker for provider-agnostic permission auto-review (used in tests). */
  autoReviewInvoker?: AutoReviewInvoker;
  prepareBranchNaming?: (workspaceId: string) => Promise<StartBranchNaming | null>;
  resolveWorkspace: (workspaceId: string) => WorkspaceRecord | null;
  /** Optional overrides for OS write sandbox testing (platform, sandboxExecPath, homeDir). */
  sandboxOptions?: Pick<PrepareSandboxedSpawnInput, "platform" | "sandboxExecPath" | "homeDir">;
  /** Localhost TCP ports blocked for sandboxed child processes (e.g. daemon main HTTP/WS API). */
  getBlockedLocalPorts?: () => readonly number[];
  /** Whether a folder is being removed, so that nothing new may start in it. */
  isRemoving?: (folder: string) => boolean;
  resolveImportedSession?: (sessionId: string) => ImportedSessionRecord | null;
  loadImportedTranscript?: (sessionId: string) => Promise<SessionTranscript | null>;
  onEvent?: (event: ChatRuntimeEvent) => void;
  onUsage?: (provider: "claude" | "codex", accountId: string | undefined, info: unknown) => void;
  /** Gives a turn access to the built-in agent tools; null when they are off. */
  agentTools?: {
    isAwaiting?(id: string): boolean;
    open(context: ToolCaller): AgentToolsConnection | null;
  };
  /** Optional timeout-guarded plugin intercept hooks. */
  pluginHooks?: {
    beforePromptSend(context: {
      agent: {
        id: string;
        workspaceId: string;
        directory: string;
        provider: string;
        title: string;
        mode: string;
      };
      prompt: string;
      attachmentCount: number;
    }): Promise<{ blocked: boolean; prompt: string; reason?: string; blockedBy?: string }>;
    beforePermissionPrompt(context: {
      agent: {
        id: string;
        workspaceId: string;
        directory: string;
        provider: string;
        title: string;
        mode: string;
      };
      permission: {
        id: string;
        tool: string;
        summary: string | null;
        command: string | null;
        input: string | null;
      };
    }): Promise<{
      denied: boolean;
      reason?: string;
      deniedBy?: string;
      notes: Array<{ pluginId: string; pluginName: string; note: string }>;
    }>;
    hasToolDisplayHooks(): boolean;
    beforeToolDisplay(context: {
      agent: {
        id: string;
        workspaceId: string;
        directory: string;
        provider: string;
        title: string;
        mode: string;
      };
      toolCall: {
        id: string;
        name: string;
        kind?: string;
        status: string;
        summary: string;
        title?: string;
        badge?: string;
        collapsed?: boolean;
        hidden?: boolean;
      };
    }): Promise<{
      summary: string;
      pluginDisplay?: { title?: string; badge?: string; collapsed?: boolean; hidden?: boolean };
    }>;
  };
}

type FollowUpSettings = NonNullable<ChatSessionState["followUpSettings"]>;

interface PendingPermissionEntry {
  request: PermissionRequest;
  scopeKey: string;
  resolve: (decision: PermissionDecision) => void;
}

interface TurnInput {
  speed?: string;
  recovery?: boolean;
  /** What the provider is sent, which begins with the conversation so far after a switch. */
  prompt: string;
  /** The user's own message, when that is not the whole prompt. */
  request?: string;
  mode: PermissionMode;
  model?: string;
  reasoningEffort?: string;
}

interface ActiveTurnRun {
  activity: TurnActivity;
  localOwner?: boolean;
  streamingBlock?: boolean;
  /** Provider's final answer, separate from progress retained in the visible transcript. */
  finalReply?: string;
  contextLimit?: number | null;
  compact?: boolean;
  contextKey: string;
  compacted?: boolean;
  previousReading?: string;
  steer?: (prompt: string) => Promise<"accepted" | "unsupported" | "unknown">;
  input?: TurnInput;
  anchor?: Anchor;
  /** Bound to the first launch, never to a quota retry or a different account. */
  onFirstLaunch?: (launch: NamingLaunch) => void;
  turnId: string;
  /** Set for scheduled runs or explicit callers opting into permission auto-review for this turn. */
  autoReview?: boolean;
  /** Set when the loop guard paused this turn so cancellation preserves the loop pause state. */
  pausedByLoopGuard?: boolean;
  /** Settles once the message is on disk, or was dropped because it could not be saved. */
  saving?: Promise<void>;
  cancelled: boolean;
  cancelReason: QuotaWaitCancelReason;
  /** Stop and archive requests, counted so that a message waiting for this turn notices them. */
  waitingForQuota: boolean;
  abortController: AbortController;
  child?: ChildProcessWithoutNullStreams;
  cancelHook?: () => Promise<void> | void;
  agentTools?: AgentToolsConnection | null;
  retryQuota?: () => void;
  promise: Promise<void>;
  attachments?: TurnAttachments;
  /** What Codex reported for the thread of a chat that had not picked a model. */
  threadSettings?: { model?: string; reasoningEffort?: string };
}

interface ClaudeCrossAccountResumeOptions {
  sourceJsonlPath: string;
  sourceDirToGuard: string;
  beforeSnap: DirectorySnapshot;
  onNativeInitVerified: () => void;
}

interface ProviderTurnExecutionOptions {
  accountOverride?: ProviderAccountLaunchOverride;
  accountId?: string;
  promptOverride?: string;
  skipNativeResume?: boolean;
  claudeCrossAccountResume?: ClaudeCrossAccountResumeOptions;
  onFirstOutput?: () => void;
  quotaGate?: AgyQuotaGate;
  /** Set on an additional or switched account: a refused model ends the turn, with no default in its place. */
  noOtherModelOn?: { accountLabel: string };
}

/** What Codex's workspace sandbox is held to in every mode but full access. */
const CODEX_CLOSED_WORKSPACE = { network_access: false, writable_roots: [] as string[] };

/**
 * Codex's `"never"` approvalPolicy declines MCP elicitations before they reach Gomsoon.
 * Granular approval with only `mcp_elicitations` enabled keeps full/auto modes free of
 * Codex command/file/rule/skill prompts while still forwarding Google Helper confirmation forms.
 */
const CODEX_ELICITATION_ONLY_APPROVAL = {
  granular: {
    sandbox_approval: false,
    rules: false,
    skill_approval: false,
    request_permissions: false,
    mcp_elicitations: true,
  },
} as const;

type CodexApprovalPolicy = "untrusted" | "on-request" | typeof CODEX_ELICITATION_ONLY_APPROVAL;

function codexApprovalPolicyMatches(reported: unknown, expected: CodexApprovalPolicy): boolean {
  if (typeof expected === "string") return reported === expected;
  if (!isRecord(reported) || !isRecord(reported["granular"])) return false;
  const got = reported["granular"];
  return Object.entries(expected.granular).every(([key, value]) => got[key] === value);
}

// Live web search reaches the web from inside any sandbox, so outside full access it is held to
// cached results. A config that turns search off stays off, whatever a project config says.
async function codexWebSearchSetting(env: Record<string, string>): Promise<"cached" | "disabled"> {
  const home = env["CODEX_HOME"] || join(homedir(), ".codex");
  const config = await readFile(join(home, "config.toml"), "utf8").catch(() => "");
  // Only the keys above the first table are the top-level ones.
  const topLevel = config.split(/^\s*\[/m)[0] ?? "";
  return /^\s*web_search\s*=\s*["']disabled["']/m.test(topLevel) ? "disabled" : "cached";
}

/** What Claude Code calls each mode. `full` is Codex's own. */
const CLAUDE_MODES: Record<PermissionMode, string> = {
  plan: "plan",
  ask: "manual",
  edits: "acceptEdits",
  review: "auto",
  auto: "bypassPermissions",
  full: "bypassPermissions",
};

/** What each ACP agent calls each mode. Antigravity skips permissions through a flag instead. */
const ACP_MODES: Record<"gemini" | "antigravity", Record<PermissionMode, string>> = {
  gemini: {
    plan: "plan",
    ask: "default",
    edits: "autoEdit",
    review: "default",
    auto: "yolo",
    full: "yolo",
  },
  antigravity: {
    plan: "plan",
    ask: "default",
    edits: "accept-edits",
    review: "auto",
    auto: "auto",
    full: "auto",
  },
};

/** Whether the sandbox Codex reports allows more than the mode does. */
async function opensSandbox(sandbox: unknown, cwd: string, mode: PermissionMode): Promise<boolean> {
  if (!isRecord(sandbox)) return false;
  if (sandbox["type"] === "dangerFullAccess" || sandbox["networkAccess"] === true) return true;
  if (mode === "plan" && sandbox["type"] !== "readOnly") return true;
  const roots = Array.isArray(sandbox["writableRoots"]) ? sandbox["writableRoots"] : [];
  const folders = [cwd, await realpath(cwd).catch(() => cwd)];
  return roots.some(
    (root) =>
      typeof root !== "string" || !folders.some((dir) => root === dir || root.startsWith(`${dir}/`)),
  );
}

/** What a request leaves a chat's model, effort and access mode at. */
function resolveSettings(
  state: ChatSessionState,
  request: UpdateChatSettingsRequest & { provider?: ChatSessionProvider },
): {
  mode: PermissionMode;
  model?: string;
  reasoningEffort?: string;
  speed?: string;
  sandboxMode?: SandboxMode | null;
} {
  const sandboxMode = request.sandboxMode === undefined ? state.sandboxMode : request.sandboxMode;
  if (request.provider && request.provider !== state.provider) {
    // Another provider knows neither the model nor the effort. Its mode is never a wider one.
    return {
      mode: supportedMode(request.provider, request.mode ?? state.mode ?? "auto"),
      model: request.model ?? undefined,
      speed: request.speed ?? undefined,
      reasoningEffort: request.reasoningEffort ?? undefined,
      sandboxMode,
    };
  }
  const model = request.model === null ? undefined : (request.model ?? state.model);
  // An effort belongs to the model it was chosen for.
  const reasoningEffort =
    request.reasoningEffort !== undefined
      ? (request.reasoningEffort ?? undefined)
      : model === state.model
        ? state.reasoningEffort
        : undefined;
  return {
    mode: supportedMode(state.provider, request.mode ?? state.mode ?? "auto"),
    model,
    speed: request.speed !== undefined ? request.speed ?? undefined : model === state.model ? state.speed : undefined,
    reasoningEffort,
    sandboxMode,
  };
}

function isAgyAccountFailure(error: unknown): boolean {
  const { kind } = classifyProviderError({ provider: "antigravity", message: String(error) });
  return kind === "auth_expired" || kind === "quota_exhausted";
}

function classifyProviderFailureForFallback(
  provider: ProviderId,
  err: unknown,
): "failover" | "transient" | "other" {
  if (!(err instanceof ProviderTurnFailure)) return "other";
  const classified = classifyProviderError({ ...err.signal, provider });
  if (classified.kind === "quota_exhausted" || classified.kind === "auth_expired") {
    return "failover";
  }
  if (classified.kind === "transient_error") {
    return "transient";
  }
  return "other";
}

function appendRollingTail(current: string, chunk: string, maxChars = 16_384): string {
  const next = current + chunk;
  return next.length <= maxChars ? next : next.slice(next.length - maxChars);
}

function extractBalancedJsonObjects(text: string): unknown[] {
  const results: unknown[] = [];
  let i = 0;
  while (i < text.length) {
    const startChar = text[i];
    if (startChar !== "{" && startChar !== "[") {
      i += 1;
      continue;
    }
    const closeChar = startChar === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i; j < text.length; j += 1) {
      const ch = text[j]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === startChar) {
        depth += 1;
      } else if (ch === closeChar) {
        depth -= 1;
        if (depth === 0) {
          end = j + 1;
          break;
        }
      }
    }
    if (end !== -1) {
      try {
        results.push(JSON.parse(text.slice(i, end)));
      } catch {
        // Ignore non-JSON brace blocks.
      }
      i = end;
    } else {
      i += 1;
    }
  }
  return results;
}

const liveChildGroupPids = new Set<number>();
let exitCleanupRegistered = false;

export function killAllTrackedChatChildGroups(): void {
  for (const pid of liveChildGroupPids) {
    try {
      if (process.platform !== "win32") {
        process.kill(-pid, "SIGKILL");
      } else {
        process.kill(pid, "SIGKILL");
      }
    } catch {
      // Group or process already gone.
    }
  }
  liveChildGroupPids.clear();
}

function registerTrackedChildGroup(child: ChildProcessWithoutNullStreams): void {
  if (typeof child.pid === "number" && child.pid > 0) trackChildGroup(child.pid);
}

/** Another feature's detached child: its group is killed with the chats' when the daemon exits. */
export function trackChildGroup(pid: number): void {
  if (pid > 0) {
    liveChildGroupPids.add(pid);
    if (!exitCleanupRegistered) {
      exitCleanupRegistered = true;
      process.once("exit", () => {
        killAllTrackedChatChildGroups();
      });
    }
  }
}

export function untrackChildGroup(pid: number): void {
  liveChildGroupPids.delete(pid);
}

function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === "win32") {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== "ESRCH";
  }
}

function canonicalizeForHash(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForHash);
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalizeForHash(value[key]);
    }
    return out;
  }
  return value;
}

function extractAcpContentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const entry of content) {
      if (typeof entry === "string") {
        parts.push(entry);
      } else if (isRecord(entry)) {
        if (typeof entry["text"] === "string") {
          parts.push(entry["text"]);
        } else if (isRecord(entry["content"]) && typeof entry["content"]["text"] === "string") {
          parts.push(entry["content"]["text"]);
        }
      }
    }
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (isRecord(content) && typeof content["text"] === "string") {
    return content["text"];
  }
  return undefined;
}

async function buildCodexUntrustedConfig(
  cwd: string,
  env: Record<string, string>,
): Promise<Record<string, unknown> | undefined> {
  const candidates = new Set<string>();
  candidates.add(cwd);
  const realCwd = await realpath(cwd).catch(() => cwd);
  candidates.add(realCwd);

  // Walk upward to include the git root (if any) because Codex resolves project trust at repo root.
  let probe = realCwd;
  for (let i = 0; i < 32; i += 1) {
    if (existsSync(join(probe, ".git"))) {
      candidates.add(probe);
      break;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  const codexHome = env["CODEX_HOME"] || join(homedir(), ".codex");
  let existingConfig = "";
  try {
    existingConfig = await readFile(join(codexHome, "config.toml"), "utf8");
  } catch {
    // No existing Codex config; none of the candidate paths are pre-trusted.
  }

  const isExplicitlyTrusted = (pathStr: string): boolean => {
    if (!existingConfig) return false;
    const escaped = pathStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sectionRe = new RegExp(
      `\\[projects\\.(?:"${escaped}"|'${escaped}')\\]([\\s\\S]*?)(?=\\n\\[|$)`,
    );
    const match = sectionRe.exec(existingConfig);
    return Boolean(match && /trust_level\s*=\s*["']trusted["']/.test(match[1] ?? ""));
  };

  const projects: Record<string, { trust_level: "untrusted" }> = {};
  for (const candidate of candidates) {
    if (!isExplicitlyTrusted(candidate)) {
      projects[candidate] = { trust_level: "untrusted" };
    }
  }

  if (Object.keys(projects).length === 0) {
    return undefined;
  }
  return { projects };
}

/** Text for the chat, which paired devices see too: file errors keep only their code, not the path. */
function turnErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { code, path, syscall } = err as NodeJS.ErrnoException;
  // A failed spawn names the CLI that is missing, which the user needs to see.
  if (!code || !path || syscall?.startsWith("spawn")) return err.message;
  return `Could not read or write a file on the Mac (${code})`;
}

function truncateText(raw: string, max = MAX_TOOL_TEXT_CHARS): string {
  if (raw.length <= max) return raw;
  return `${raw.slice(0, max)}\n… [truncated]`;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

const SECRET_KEY_RE = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API[-_]?KEY|AUTH|COOKIE|PRIVATE[-_]?KEY)/i;

function sanitizeUrlForSummary(raw: string): string {
  const clipped = raw.slice(0, 1000);
  if (clipped.startsWith("//")) {
    try {
      const parsed = new URL(`https:${clipped}`);
      return `//${parsed.host}${parsed.pathname}`;
    } catch {
      return (clipped.split(/[?#]/, 1)[0] ?? clipped).replace(/^\/\/[^\s/@]+@/, "//[redacted]@");
    }
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(clipped)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(clipped)) {
      const scheme = clipped.slice(0, clipped.indexOf(":") + 1);
      return `${scheme}[redacted]`;
    }
    return (clipped.split(/[?#]/, 1)[0] ?? clipped).replace(/^[^/\s]+@/, "[redacted]@");
  }
  try {
    const parsed = new URL(clipped);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return `${parsed.origin}${parsed.pathname}`;
    }
    if (parsed.host) {
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    }
    return `${parsed.protocol}[redacted]`;
  } catch {
    return (clipped.split(/[?#]/, 1)[0] ?? clipped).replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@");
  }
}

function redactUrlUserinfo(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    let prefixEnd = -1;
    // Match scheme:// (anchored on valid scheme start)
    if (/[a-zA-Z]/.test(s[i]!)) {
      let j = i + 1;
      while (j < s.length && /[a-zA-Z0-9+.-]/.test(s[j]!)) j++;
      if (s.startsWith("://", j)) {
        prefixEnd = j + 3;
      }
    } else if (
      s.startsWith("//", i) &&
      (i === 0 || /[\s"'`(;,&|]/.test(s[i - 1]!))
    ) {
      prefixEnd = i + 2;
    }

    if (prefixEnd !== -1) {
      let authEnd = prefixEnd;
      while (authEnd < s.length && !/[\s/?#"'`]/.test(s[authEnd]!)) authEnd++;
      const authority = s.slice(prefixEnd, authEnd);
      const lastAt = authority.lastIndexOf("@");
      if (lastAt !== -1) {
        out += s.slice(i, prefixEnd) + "[redacted]@" + authority.slice(lastAt + 1);
        i = authEnd;
        continue;
      }
      out += s.slice(i, authEnd);
      i = authEnd;
      continue;
    }
    out += s[i]!;
    i++;
  }
  return out;
}

function consumeQuotedOrToken(s: string, start: number, stopRe: RegExp): number {
  if (start >= s.length) return start;
  const ch = s[start]!;
  if (ch === '"' || ch === "'" || ch === "`") {
    let i = start + 1;
    while (i < s.length) {
      if (s[i] === "\\" && i + 1 < s.length) {
        i += 2;
        continue;
      }
      if (s[i] === ch) return i + 1;
      i++;
    }
    return s.length;
  }
  let i = start;
  while (i < s.length && !stopRe.test(s[i]!)) i++;
  return i;
}

function redactHeaderValue(s: string, pattern: RegExp, quoteAwareLine: boolean): string {
  let out = "";
  let pos = 0;
  pattern.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(s)) !== null) {
    const valStart = m.index + m[0].length;
    if (valStart < pos) continue;
    let valEnd = valStart;
    if (quoteAwareLine) {
      // Find enclosing quote if header sits inside -H "Cookie: ..." or -H 'Cookie: ...'
      let enclosingQuote: string | null = null;
      for (let k = m.index - 1; k >= pos; k--) {
        const c = s[k]!;
        if (c === '"' || c === "'") {
          enclosingQuote = c;
          break;
        }
        if (c === "\n") break;
      }
      while (valEnd < s.length) {
        const c = s[valEnd]!;
        if (c === "\n") break;
        if (c === "\\" && valEnd + 1 < s.length) {
          valEnd += 2;
          continue;
        }
        if (enclosingQuote ? c === enclosingQuote : c === '"' || c === "'") break;
        valEnd++;
      }
    } else {
      valEnd = consumeQuotedOrToken(s, valStart, /[\s"'`;&|)]/);
    }
    out += s.slice(pos, valStart) + "[redacted]";
    pos = valEnd;
    pattern.lastIndex = pos;
  }
  return out + s.slice(pos);
}

function redactKeyValueSecrets(s: string): string {
  const delimRe = /[\s"'`(;,&|?{,:]/;
  const keyCharRe = /[A-Za-z0-9_-]/;
  let out = "";
  let i = 0;
  while (i < s.length) {
    const atBoundary = i === 0 || delimRe.test(s[i - 1]!);
    if (atBoundary && keyCharRe.test(s[i]!)) {
      let k = i;
      while (k < s.length && keyCharRe.test(s[k]!) && k - i < 64) k++;
      if (k - i >= 3 && k < s.length && s[k] === "=") {
        const key = s.slice(i, k);
        if (SECRET_KEY_RE.test(key)) {
          const isQuery = i > 0 && (s[i - 1] === "?" || s[i - 1] === "&");
          const valEnd = consumeQuotedOrToken(
            s,
            k + 1,
            isQuery ? /[&\s"'`#;&|)]/ : /[\s"'`;&|)]/,
          );
          out += `${key}=[redacted]`;
          i = valEnd;
          continue;
        }
      }
    }
    out += s[i]!;
    i++;
  }
  return out;
}

export function redactSummaryText(raw: string): string {
  let text = redactUrlUserinfo(raw.slice(0, 1000));
  text = text.replace(/\b(Bearer|Basic|Token|ApiKey)\s+[A-Za-z0-9._~+/=:-]{8,}/gi, "$1 [redacted]");
  text = redactHeaderValue(text, /\b(x-api-key)\s*:\s*/gi, false);
  text = redactHeaderValue(text, /\b(cookie)\s*:\s*/gi, true);
  text = redactHeaderValue(text, /(?:^|[\s;|&(])(--user(?:\s+|=)|-u(?:\s+|=?))/g, false);
  text = redactKeyValueSecrets(text);
  return text;
}

export function resolveClaudePriorPlan(
  messages: readonly ChatMessage[],
  _assistantMessage: ChatMessage,
  options: {
    skipNativeResume?: boolean;
    nativeId?: string | null;
    planNativeId?: string | null;
  },
): ChatPlan | undefined {
  if (options.skipNativeResume || !options.nativeId) return undefined;
  if (options.planNativeId && options.planNativeId !== options.nativeId) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    if (m.provider && m.provider !== "claude") return undefined;
    if (m.plan?.entries.length) return m.plan;
  }
  return undefined;
}

export function summarizeInput(
  input: unknown,
  options?: { allowProse?: boolean },
): {
  summary: string;
  command?: string;
  filePath?: string;
  cwd?: string;
  formatted?: string;
  rawInput?: unknown;
} {
  const allowProse = options?.allowProse !== false;
  if (typeof input === "string") {
    const trimmed = input.trim();
    return {
      summary: trimmed ? truncateText(redactSummaryText(trimmed), 200) : "",
      formatted: truncateText(input),
      rawInput: input,
    };
  }
  if (isRecord(input)) {
    const command =
      nonEmptyString(input["command"]) ??
      nonEmptyString(input["cmd"]) ??
      nonEmptyString(input["CommandLine"]) ??
      (Array.isArray(input["command"]) && input["command"].length > 0
        ? nonEmptyString(input["command"].map(String).join(" "))
        : undefined);
    // Explicit file targets outrank search patterns so write/edit permission prompts cannot be spoofed.
    const explicitFileTarget =
      nonEmptyString(input["file_path"]) ??
      nonEmptyString(input["Path"]) ??
      nonEmptyString(input["TargetFile"]) ??
      nonEmptyString(input["AbsolutePath"]) ??
      nonEmptyString(input["notebook_path"]);
    const bareDirOrPath =
      nonEmptyString(input["path"]) ??
      nonEmptyString(input["DirectoryPath"]);
    const filePath = explicitFileTarget ?? bareDirOrPath;
    const cwd =
      nonEmptyString(input["cwd"]) ??
      nonEmptyString(input["workdir"]) ??
      nonEmptyString(input["Cwd"]);
    const changePaths = Array.isArray(input["changes"])
      ? input["changes"]
          .map((c) => (isRecord(c) ? nonEmptyString(c["path"]) : undefined))
          .filter((p): p is string => Boolean(p))
      : [];
    const rawUrl = nonEmptyString(input["url"]) ?? nonEmptyString(input["Url"]);
    const safeUrl = rawUrl ? sanitizeUrlForSummary(rawUrl) : undefined;
    const searchTarget =
      nonEmptyString(input["pattern"]) ??
      nonEmptyString(input["query"]) ??
      nonEmptyString(input["Query"]) ??
      safeUrl ??
      nonEmptyString(input["glob"]) ??
      nonEmptyString(input["SearchDirectory"]) ??
      nonEmptyString(input["SearchPath"]);
    const serverName = nonEmptyString(input["server"]) ?? nonEmptyString(input["ServerName"]);
    const toolName = nonEmptyString(input["tool"]) ?? nonEmptyString(input["ToolName"]);
    const mcpLabel = serverName && toolName ? `${serverName}/${toolName}` : undefined;
    const proseLabel = allowProse
      ? nonEmptyString(input["toolSummary"]) ??
        nonEmptyString(input["subject"]) ??
        nonEmptyString(input["Subject"]) ??
        nonEmptyString(input["Role"]) ??
        nonEmptyString(input["description"])
      : undefined;
    const formatted = truncateText(JSON.stringify(input, null, 2));
    const best =
      command ??
      explicitFileTarget ??
      (changePaths.length > 0 ? changePaths.join(", ") : undefined) ??
      mcpLabel ??
      searchTarget ??
      bareDirOrPath ??
      proseLabel;
    return {
      summary: best ? truncateText(redactSummaryText(best), 200) : "",
      command,
      filePath: filePath ?? changePaths[0],
      cwd,
      formatted,
      rawInput: input,
    };
  }
  return { summary: "" };
}

// Strict exact-match scoping for "Allow for session" using SHA-256 over the full canonical input
// plus effective cwd so approving one command/edit never approves different arguments or long-prefix variants.
export function buildPermissionScopeKey(info: {
  toolName: string;
  command?: string;
  filePath?: string;
  cwd: string;
  summary: string;
  rawInput?: unknown;
}): string {
  const payload = canonicalizeForHash({
    toolName: info.toolName,
    cwd: info.cwd,
    command: info.command?.trim() ?? null,
    filePath: info.filePath ?? null,
    input: info.rawInput !== undefined ? info.rawInput : info.summary,
  });
  const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return `exact\0${info.toolName}\0${digest}`;
}

// Some CLI versions omit cwd. Check it when reported, allowing path aliases.
function directoryMismatch(reported: unknown, expected: string): boolean {
  if (typeof reported !== "string" || reported === expected) return false;
  try {
    return realpathSync(reported) !== realpathSync(expected);
  } catch {
    return true;
  }
}

async function writeJsonAtomic0600(filePath: string, data: unknown, beforeCommit?: () => void): Promise<void> {
  let targetMode = 0o600;
  try {
    const existing = await stat(filePath);
    targetMode = existing.mode & 0o777;
  } catch {
    // New file defaults to 0o600.
  }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      mode: targetMode,
    });
    await chmod(tmp, targetMode);
    if (beforeCommit) {
      // Do not yield to workspace removal between validation and publication.
      beforeCommit();
      renameSync(tmp, filePath);
    } else {
      await rename(tmp, filePath);
    }
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

function deriveTitle(prompt: string): string {
  const single = prompt.replace(/\s+/g, " ").trim();
  if (single.length <= 72) return single || "New chat";
  return `${single.slice(0, 71)}…`;
}

const PLUGIN_NOTE_CHARS = 500;
/** Per plugin and chat, so that a plugin in a loop cannot grow a chat without end. */
const PLUGIN_NOTES_KEPT = 100;

function cloneState(state: ChatSessionState): ChatSessionState {
  return {
    ...state,
    ...(state.queue ? {queue: structuredClone(state.queue)} : {}),
    ...(state.originalFolder ? { originalFolder: { ...state.originalFolder } } : {}),
    ...(state.sessionGoal
      ? {
          sessionGoal: {
            ...state.sessionGoal,
            steps: state.sessionGoal.steps.map((e) => ({ ...e })),
          },
        }
      : {}),
    pendingPermissions: state.pendingPermissions.map((p) => ({ ...p })),
    loopPause: state.loopPause ? { ...state.loopPause } : null,
    quotaWait: state.quotaWait ? { ...state.quotaWait } : null,
    accountSwitches: (state.accountSwitches ?? []).map((s) => ({ ...s })),
    messages: state.messages.map((m) => ({
      ...m,
      toolCalls: m.toolCalls.map((t) => ({ ...t })),
      ...(m.thoughts ? { thoughts: m.thoughts.map((t) => ({ ...t })) } : {}),
      ...(m.plan ? { plan: { ...m.plan, entries: m.plan.entries.map((e) => ({ ...e })) } } : {}),
    })),
  };
}

function signalProcessGroupOrChild(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to direct child signal if not group leader.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

async function terminateProcessGroup(
  child: ChildProcessWithoutNullStreams,
  graceMs = CANCEL_GRACE_MS,
): Promise<boolean> {
  try {
    child.stdin.end();
  } catch {
    // Ignore closed stdin.
  }

  const pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : null;

  const isStillAlive = (): boolean => {
    if (!hasChildExited(child)) return true;
    if (pid !== null && isProcessGroupAlive(pid)) return true;
    return false;
  };

  const waitUntilGroupGone = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (!isStillAlive()) {
        resolve(true);
        return;
      }
      const deadline = Date.now() + ms;
      const poll = setInterval(() => {
        if (!isStillAlive()) {
          clearInterval(poll);
          resolve(true);
        } else if (Date.now() >= deadline) {
          clearInterval(poll);
          resolve(!isStillAlive());
        }
      }, 35);
      poll.unref();
    });

  let stopped = true;
  // Always signal the child's entire process group even if the leader already exited,
  // so surviving descendants cannot outlive cancellation or shutdown.
  if (isStillAlive()) {
    signalProcessGroupOrChild(child, "SIGTERM");
    if (!(await waitUntilGroupGone(graceMs))) {
      signalProcessGroupOrChild(child, "SIGKILL");
      stopped = await waitUntilGroupGone(350);
    }
  }

  if (pid !== null) {
    liveChildGroupPids.delete(pid);
  }

  // Destroy stdio so any orphaned grandchild holding an inherited pipe cannot block exit/close.
  try {
    child.stdout.destroy();
    child.stderr.destroy();
  } catch {
    // Ignore already destroyed streams.
  }
  return stopped;
}

function writeNdjson(child: ChildProcessWithoutNullStreams, payload: Record<string, unknown>): void {
  if (child.stdin.destroyed || !child.stdin.writable) return;
  try {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // Ignore closed stdin during shutdown.
  }
}

function attachNdjsonReader(
  child: ChildProcessWithoutNullStreams,
  onMessage: (msg: Record<string, unknown>) => void,
  onOversizedLine?: (err: Error) => void,
): void {
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    if (Buffer.byteLength(buf, "utf8") > MAX_STDOUT_LINE_BYTES) {
      buf = "";
      onOversizedLine?.(
        new Error(`Provider stdout line exceeded ${MAX_STDOUT_LINE_BYTES} bytes`),
      );
      return;
    }
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) {
          onMessage(parsed);
        }
      } catch {
        // Ignore stray non-JSON stdout startup lines.
      }
    }
  });
}

const RECOVERY_PROMPT = "Resume the interrupted task. Check what already finished before continuing. Do not repeat completed actions.";

export function finalizeUnfinishedToolCalls(
  messages: ChatMessage[],
  options?: { endedAt?: string; interrupted?: boolean; stampEndedAt?: boolean },
): void {
  const stampEndedAt = options?.stampEndedAt !== false;
  const endedAt = options?.endedAt ?? new Date().toISOString();
  const forceInterrupted = options?.interrupted === true;
  for (const msg of messages) {
    const wasStreaming = msg.streaming;
    if (stampEndedAt && (wasStreaming || (msg.startedAt && !msg.endedAt))) {
      msg.endedAt ??= endedAt;
    }
    msg.streaming = false;
    for (const tc of msg.toolCalls) {
      if (tc.status === "running" || tc.status === "pending") {
        tc.status = "error";
        if (!tc.output) {
          tc.output = "Interrupted before completion";
        }
      }
    }
    if (msg.thoughts) {
      for (const th of msg.thoughts) {
        if (!th.done) {
          th.done = true;
          if (stampEndedAt) th.endedAt ??= endedAt;
        }
      }
    }
    if (msg.plan) {
      const failed = forceInterrupted || Boolean(msg.interrupted);
      for (const entry of msg.plan.entries) {
        if (entry.status === "in_progress") {
          entry.status = failed ? "failed" : "completed";
        }
      }
    }
  }
}

/** A saved transcript as it is shown after a restart. */
function loadedMessages(sess: ChatSessionState): ChatMessage[] {
  const cleanAntigravityWrapper = sess.provider === "antigravity" && Boolean(sess.importedAt);
  const messages = sess.messages.map((m) => ({
    ...m,
    ...(cleanAntigravityWrapper && m.role === "user"
      ? { text: stripUserRequestWrapper(m.text) }
      : {}),
    // A turn that ended, however it ended, was saved without this flag.
    ...(m.streaming ? { interrupted: true } : {}),
    toolCalls: m.toolCalls.map((t) => ({ ...t })),
    ...(m.thoughts ? { thoughts: m.thoughts.map((t) => ({ ...t })) } : {}),
    ...(m.plan ? { plan: { ...m.plan, entries: m.plan.entries.map((e) => ({ ...e })) } } : {}),
  }));
  finalizeUnfinishedToolCalls(messages, { stampEndedAt: false });
  return messages;
}

/** Throws rather than give an empty transcript for a file it cannot vouch for. */
function parseChatFile(raw: string, sessionId: string) {
  const data = JSON.parse(raw);
  const session = ChatSessionStateSchema.parse(data);
  if (session.sessionId !== sessionId) throw new Error("The chat file belongs to another chat");
  return { session, rewindHistory: data.rewindHistory as unknown };
}

const GOOGLE_HELPER_CONFIRM_SUMMARY =
  "Google Helper requires one-time confirmation in an updated client.";

const helperApprovalSchema = z.object({
  type: z.literal("object"),
  required: z.tuple([z.literal("approval_choice")]),
  properties: z.strictObject({
    approval_choice: z.object({
      type: z.literal("string"),
      title: z.string().regex(/\S/),
      enum: z.tuple([z.literal("ALLOW_ONCE"), z.literal("DENY_ONCE")]),
      enumNames: z.tuple([z.literal("Allow once"), z.literal("Deny")]).optional(),
    }),
  }),
});

const helperForm = z.object({
  mode: z.literal("form"),
  message: z.string().regex(/\S/),
  requestedSchema: helperApprovalSchema,
});

const claudeHelperForm = z.object({
  mode: z.literal("form"),
  message: z.string().regex(/\S/),
  requested_schema: helperApprovalSchema,
});

export class ChatRuntimeManager {
  private readonly sessionsDir: string;
  private readonly options: ChatRuntimeOptions;
  private readonly accountManager?: AccountManager;
  private readonly turnRouter?: TurnRouter;
  private readonly sessions = new Map<string, ChatSessionState>();
  /**
   * Archived chats held without their transcripts: `messages` is empty and the file has them.
   * Hand one out through `view`, and `hydrate` it before it can change its messages.
   */
  private readonly dormant = new WeakSet<ChatSessionState>();
  private readonly archiving = new Set<string>();
  private readonly deleting = new Set<string>();
  private readonly retained = new Map<string, NonNullable<ChatSessionState["originalFolder"]>>();
  private readonly hydrating = new Map<string, Promise<ChatSessionState | null>>();
  // Check inline before mutating: awaiting a helper on the uncontended path would allow a move to start.
  private readonly moving = new Map<string, Promise<void>>();
  private readonly activityDevices = new Map<string, number>();
  private readonly activeTurns = new Map<string, ActiveTurnRun>();
  /** What each plugin note said when it was last saved, so that a failed save is tried again. */
  private readonly savedNotes = new WeakMap<object, string>();
  private readonly sessionWriteQueues = new Map<string, Promise<void>>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly permissionEpoch = new Map<string, number>();
  private readonly allowedGrantsBySession = new Map<string, Set<string>>();
  private readonly naming = new AbortController();
  private migration?: Promise<void>;
  private readonly titleJobs = new Map<string, AbortController>();
  private disposed = false;
  private confirmSocket?: ConfirmSocketServer;
  private confirmSocketStart?: Promise<ConfirmSocketServer | null>;
  /** Stops asked for, per chat, so a message still on its way can tell that one arrived. */
  private readonly stopRequests = new Map<string, number>();

  /** Also serves the upload routes. */
  readonly attachments: AttachmentStore;

  private constructor(
    sessionsDir: string,
    options: ChatRuntimeOptions,
    loaded: ChatSessionState[],
    dormant: ReadonlySet<ChatSessionState>,
  ) {
    this.sessionsDir = sessionsDir;
    this.options = options;
    this.attachments = new AttachmentStore(options.homeDir);
    this.accountManager = options.accountManager;
    if (options.accountManager) {
      this.turnRouter = new TurnRouter({
        ...(options.turnRouterOptions ?? {}),
        accountStore: options.accountManager,
        sanitizeErrorMessage: (provider, message) => this.sanitizeErrorText(provider, message),
      });
    }
    for (const sess of loaded) {
      const messages = loadedMessages(sess);
      const sanitized: ChatSessionState = {
        ...sess,
        status:
          sess.status === "running" ||
          sess.status === "waiting_permission" ||
          sess.status === "waiting_for_quota"
            ? "idle"
            : sess.status,
        activeTurnId: null,
        pendingPermissions: [],
        quotaWait: null,
        accountSwitches: sess.accountSwitches ?? [],
        messages,
      };
      // Only a live turn or a shutdown marker counts. Old interrupted messages
      // are history, and a skipped manual offer must never become automatic.
      const interrupted = sess.status === "running" && sess.messages.at(-1)?.streaming;
      if ((interrupted || sess.restartRecovery) && !sess.archivedAt &&
          !options.resolveImportedSession?.(sess.sessionId)?.archivedAt &&
          !options.resolveWorkspace(sess.workspaceId)?.archivedAt) {
        sanitized.restartRecovery = sess.restartRecovery === "manual" || options.getConfig().resumeOnStartup === false
          ? "manual" : "automatic";
      } else {
        delete sanitized.restartRecovery;
      }
      if (sess.status !== sanitized.status) sanitized.sidebarOutcome = "failed";
      // Without its journal this would forget that a rewind can be undone.
      if (dormant.has(sess)) this.dormant.add(sanitized);
      else restoreJournal(sanitized, journal(sess));
      this.sessions.set(sanitized.sessionId, sanitized);
    }
  }

  static async create(options: ChatRuntimeOptions): Promise<ChatRuntimeManager> {
    const sessionsDir = join(options.homeDir, "chat-sessions");
    await mkdir(sessionsDir, { recursive: true });
    // Sweep any orphaned Gemini/Claude handoff temp files left behind by a prior crash/SIGKILL.
    await sweepStaleHandoffFiles(options.homeDir).catch(() => undefined);
    await new AttachmentStore(options.homeDir).sweep(sessionsDir).catch(() => undefined);
    const loaded: ChatSessionState[] = [];
    const retained = new Map<string, NonNullable<ChatSessionState["originalFolder"]>>();
    const dormant = new Set<ChatSessionState>();
    try {
      const entries = await readdir(sessionsDir);
      for (const name of entries) {
        if (!name.endsWith(".json")) continue;
        try {
          const file = join(sessionsDir, name);
          let session = await readSummaryCache(file);
          let archived = Boolean(session);
          if (!session) {
            // Taken first: a change made during the read must not look already cached.
            const stamp = await fileStamp(file);
            const data = JSON.parse(await readFile(file, "utf8"));
            if (data.deleted === true) {
              const id = name.slice(0, -5);
              if (data.imported) options.hideImport?.(id);
              const folder = OriginalChatFolderSchema.safeParse(data.originalFolder);
              if (folder.success && folder.data.sessionId === id) retained.set(id, folder.data);
              continue;
            }
            session = ChatSessionStateSchema.parse(data);
            // Only a file that can be found again by its chat's ID may be left unread.
            archived = Boolean(session.archivedAt) && SAFE_ID_RE.test(session.sessionId) &&
              name === `${session.sessionId}.json`;
            if (archived) {
              await writeSummaryCache(file, stamp, session);
              session.messages = [];
            } else {
              restoreJournal(session, data.rewindHistory);
            }
          }
          if (session.projectId === undefined) session.projectId = session.workspaceId;
          // A crash can leave a draft plus a completed reservation. Never
          // create or adopt a directory from a pending (path-only) reservation.
          if (!session.cwd && name === session.sessionId + ".json") {
            const reservation = join(sessionsDir, name + ".reservation");
            const saved = await readFile(reservation, "utf8").catch(() => null);
            if (saved) {
              try {
                const original = OriginalChatFolderSchema.parse(JSON.parse(saved));
                const restored = { ...session, cwd: original.path, originalFolder: original };
                if (verifiedOriginal(restored, options.documentsDir)) Object.assign(session, restored);
              } catch {
                // An incomplete reservation is handled on the next send.
              }
            }
          }
          loaded.push(session);
          if (archived) dormant.add(session);
        } catch {
          // Skip malformed session file rather than blocking daemon boot.
        }
      }
    } catch {
      // Directory empty or unreadable.
    }
    const runtime = new ChatRuntimeManager(sessionsDir, options, loaded, dormant);
    const limits = await readFile(join(options.homeDir, "context-limits.json"), "utf8").catch(() => null);
    if (limits) {
      try {
        const defaults: unknown = JSON.parse(limits);
        if (isRecord(defaults)) {
          for (const [key, value] of Object.entries(defaults)) {
            const setting = ContextDefaultSchema.safeParse(value);
            if (setting.success) runtime.contextDefaults.set(key, setting.data);
          }
        }
      } catch {
        console.warn("Ignoring malformed context-limits.json");
      }
    }
    const stored = await readFile(join(options.homeDir, "follow-ups.json"), "utf8").catch(() => null);
    if (stored) {
      try {
        const raw: unknown = JSON.parse(stored);
        if (isRecord(raw)) {
          const sanitized = {
            ...raw,
            activityDisplay: ActivityDisplaySchema.safeParse(raw["activityDisplay"]).success
              ? raw["activityDisplay"]
              : undefined,
          };
          const parsed = FollowUpSettingsSchema.safeParse(sanitized);
          if (parsed.success) runtime.followUpSettings = parsed.data;
          else console.warn("Ignoring malformed follow-ups.json");
        }
      } catch {
        console.warn("Ignoring malformed follow-ups.json");
      }
    }
    for (const state of runtime.sessions.values()) {
      state.followUpSettings = runtime.followUpSettings;
      if (state.pendingSteers?.length) {
        state.deliveryUnknown = true;
        state.queuePaused = true;
        delete state.pendingSteers;
      }
      if (state.queue?.length && !state.restartRecovery) state.queuePaused = true;
    }
    // Only inspect archived transcripts for plausible legacy receivers.
    for (const state of runtime.sessions.values()) {
      if (!state.parentSessionId) continue;
      const parent = runtime.sessions.get(state.parentSessionId);
      if (!parent?.archivedAt || parent.workspaceId !== state.workspaceId || parent.cwd !== state.cwd ||
          options.sharing?.blocks(state.cwd)) continue;
      const title = nextChatTitle(parent.title);
      if (!transferPrefix.test(state.title) && state.title !== title) continue;
      const messages = await runtime.readSearchMessages(parent.sessionId).catch(() => null);
      const replies = state.archivedAt
        ? await runtime.readSearchMessages(state.sessionId).catch(() => null) : state.messages;
      if (!messages || !replies || !legacyHandoff(messages, { sessionId: state.sessionId, messages: replies })) continue;
      // Startup normalizes interrupted turns and rewind controls in memory. Change only
      // the three transfer fields in the original file so recovery can still read it.
      const file = runtime.sessionFilePath(state.sessionId);
      if (!file) continue;
      try {
        const stored = JSON.parse(await readFile(file, "utf8"));
        if (stored.sessionId !== state.sessionId || stored.parentSessionId !== parent.sessionId ||
            stored.revision !== state.revision) continue;
        delete stored.parentSessionId;
        stored.title = title;
        stored.revision = state.revision + 1;
        await writeJsonAtomic0600(file, stored);
        delete state.parentSessionId;
        state.title = title;
        runtime.bumpRevision(state);
      } catch {
        console.warn("Could not detach a legacy handoff. Will retry at next startup.");
      }
    }
    for (const [id, folder] of retained) runtime.retained.set(id, folder);
    // Persist manual offers before exposing the daemon, including after a crash.
    for (const original of loaded) {
      const state = runtime.sessions.get(original.sessionId)!;
      if (state.restartRecovery === "manual" && original.restartRecovery !== "manual") {
        await runtime.persistSession(state);
      }
    }
    if (options.generateNames) {
      runtime.migration = migrateTitles(options.homeDir, runtime.sessions.values(),
        (state, prompt) => runtime.migrateTitle(state, prompt), runtime.naming.signal)
        .catch(() => console.warn("Could not save chat title migration progress"));
    }
    return runtime;
  }

  /** A failed schedule owns its entire agent tree, even if only a child was running. */
  async discardScheduledRecovery(root: string): Promise<void> {
    const children = new Map<string, string[]>();
    for (const { sessionId, parentSessionId } of this.sessions.values()) {
      if (!parentSessionId) continue;
      const ids = children.get(parentSessionId) ?? [];
      ids.push(sessionId);
      children.set(parentSessionId, ids);
    }
    const tree = new Set([root]);
    for (const id of tree) {
      for (const child of children.get(id) ?? []) tree.add(child);
      if (this.sessions.get(id)?.restartRecovery) await this.cancelTurn(id);
    }
  }

  // Start only after the daemon has attached tools, accounts and plugins.
  startRecovery(): void {
    for (const state of this.sessions.values()) {
      if (state.restartRecovery === "automatic") this.enqueueRecovery(state);
    }
  }

  resumeInterrupted(id: string): boolean {
    const state = this.sessions.get(id);
    if (this.disposed || state?.restartRecovery !== "manual" || this.blocksTurns(id)) return false;
    this.enqueueRecovery(state);
    return true;
  }

  private readonly loopGuards = new Map<string, LoopGuardTracker>();

  private getLoopGuard(sessionId: string): LoopGuardTracker {
    let tracker = this.loopGuards.get(sessionId);
    if (!tracker) {
      tracker = new LoopGuardTracker();
      this.loopGuards.set(sessionId, tracker);
    }
    return tracker;
  }

  private shouldForceHostPermissionCallback(): boolean {
    return hasRestrictiveHostRules(this.options.getConfig().safety.permissionRules);
  }

  private isAutoReviewActive(state: ChatSessionState, run?: ActiveTurnRun): boolean {
    if (run?.autoReview) return true;
    const enabledWorkspaces = this.options.getConfig().safety.autoReview.enabledWorkspaces;
    if (!enabledWorkspaces.length || !state.cwd) return false;
    const normalizeWs = (p: string): string => {
      const abs = resolve(p);
      try {
        return realpathSync(abs);
      } catch {
        return abs;
      }
    };
    const currentCwd = normalizeWs(state.cwd);
    return enabledWorkspaces.some((ws) => normalizeWs(ws) === currentCwd);
  }

  private async invokeAutoReviewer(params: {
    provider: ChatSessionProvider;
    model?: string;
    prompt: string;
    signal: AbortSignal;
  }): Promise<string> {
    if (this.options.autoReviewInvoker) {
      return this.options.autoReviewInvoker(params);
    }
    if (!isBuiltinProvider(params.provider)) {
      throw new Error(`Provider '${params.provider}' does not support headless auto-review`);
    }
    const launch = await this.resolveBinaryForProvider(params.provider);
    return invokeBuiltInReviewerCli(
      params.provider,
      { ...launch, ...(params.model ? { model: params.model } : {}) },
      params.prompt,
      params.signal,
      this.options.getConfig().safety.autoReview.timeoutMs,
    );
  }

  /**
   * Resets the loop-guard failure counter, clears the pause state, and immediately sends a resume
   * prompt so the chat continues from where it stopped. Returns null if no pause is active or the
   * chat is already busy.
   */
  async resumeLoopPause(
    sessionId: string,
  ): Promise<{ session: ChatSessionState; turnId: string } | null> {
    const activeBeforeLock = this.activeTurns.get(sessionId);
    if (activeBeforeLock?.pausedByLoopGuard) {
      await activeBeforeLock.promise.catch(() => undefined);
    }
    return this.serial(sessionId, async () => {
      const active = this.activeTurns.get(sessionId);
      if (active?.pausedByLoopGuard) {
        await active.promise.catch(() => undefined);
      }
      const state = this.sessions.get(sessionId);
      if (
        this.disposed ||
        !state?.loopPause ||
        this.isBusy(sessionId) ||
        this.blocksTurns(sessionId)
      ) {
        return null;
      }
      const pause = state.loopPause;
      const resumePrompt =
        `Loop guard paused the previous turn after ${pause.consecutiveFailures} identical failures of ${pause.toolName}. ` +
        "The user reviewed the situation and asked to resume. Try a different approach or diagnose the failure before repeating the same command.";
      // Keep state.loopPause intact until startTurn atomically clears it, emits chat_loop_resolved,
      // and starts the new turn so an error before turn start never loses the pause banner.
      return this.startTurn(
        sessionId,
        { prompt: resumePrompt },
        {
          noWiderAccess: true,
          hookApplied: true,
          ...(pause.autoReview ? { autoReview: true } : {}),
        },
      );
    });
  }

  /** Clears the active loop-pause banner and resets the failure counter without starting a turn. */
  async dismissLoopPause(sessionId: string): Promise<ChatSessionState | null> {
    return this.serial(sessionId, async () => {
      const state = this.sessions.get(sessionId);
      if (this.disposed || !state?.loopPause) return null;
      const pauseId = state.loopPause.id;
      state.loopPause = null;
      this.getLoopGuard(sessionId).reset();
      const rev = this.bumpRevision(state);
      await this.persistSession(state);
      this.emit({
        type: "chat_loop_resolved",
        sessionId,
        pauseId,
        action: "dismissed",
        revision: rev,
      });
      this.emit({ type: "chat_session_updated", session: cloneState(state) });
      return cloneState(state);
    });
  }

  private readonly claudePlanNativeId = new Map<string, string>();
  private readonly recoveryQueue = new Set<ChatSessionState>();
  private recovering = 0;

  private enqueueRecovery(state: ChatSessionState): void {
    state.restartRecovery = "queued";
    this.bumpRevision(state);
    this.emit({ type: "chat_session_updated", session: cloneState(state) });
    this.recoveryQueue.add(state);
    this.pumpRecovery();
  }

  private pumpRecovery(): void {
    while (!this.disposed && this.recovering < 4 && this.recoveryQueue.size) {
      const state = this.recoveryQueue.values().next().value!;
      this.recoveryQueue.delete(state);
      if (state.restartRecovery !== "queued" || this.sessions.get(state.sessionId) !== state) continue;
      this.recovering++;
      void this.continueChat(state).finally(() => {
        this.recovering--;
        this.pumpRecovery();
      });
    }
  }

  private async continueChat(state: ChatSessionState): Promise<void> {
    try {
      const { turnId } = await this.sendTurn(state.sessionId, {
        prompt: RECOVERY_PROMPT,
      }, { noWiderAccess: true, recovery: true, hookApplied: true });
      const run = this.activeTurns.get(state.sessionId);
      if (run?.turnId !== turnId) return;
      // Slow providers should not hold up the rest of startup indefinitely.
      let finish!: () => void;
      const release = new Promise<void>(resolve => { finish = resolve; });
      const timeout = setTimeout(finish, 30_000);
      timeout.unref();
      try {
        await Promise.race([run.promise, release]);
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      if (!state.restartRecovery || this.disposed || this.sessions.get(state.sessionId) !== state) return;
      state.restartRecovery = "manual";
      this.bumpRevision(state);
      this.emit({ type: "chat_session_updated", session: cloneState(state) });
    }
  }

  private canRename(state: ChatSessionState): boolean {
    return !this.disposed && !state.archivedAt && !this.deleting.has(state.sessionId) &&
      this.sessions.get(state.sessionId) === state &&
      !this.options.resolveWorkspace(state.workspaceId)?.archivedAt;
  }

  private async migrateTitle(state: ChatSessionState, prompt: string): Promise<void> {
    const generate = this.options.generateNames;
    const { provider, activeAccountId, nativeAccountId, title, model } = state;
    if (!isBuiltinProvider(provider) || !generate || !this.canRename(state) || this.options.getConfig().providers?.[provider]?.enabled === false) return;
    const accountId = activeAccountId ?? nativeAccountId;
    const accounts = this.accountManager;
    if (!accountId && accounts?.getState().unlinkedDefaultProviders.includes(provider)) return;
    const override = accountId && accounts ? await accounts.prepareLaunchOverride(provider, accountId) : undefined;
    const launch = await this.resolveBinaryForProvider(provider, override);
    if (!this.canRename(state) || state.titleSource || state.title !== title) return;
    const names = await generate(provider, { ...launch, model }, redactOnboardingText(prompt, this.allSecrets()),
      this.naming.signal, false);
    if (names.title && state.title === title && !state.titleSource) {
      await this.writeTitle(state, names.title, "generated");
    }
  }

  async setSessionTitle(id: string, title: string, ticket: boolean): Promise<boolean> {
    const state = this.sessions.get(id);
    if (!state) throw new ChatSessionNotFoundError(id);
    return this.writeTitle(state, title, ticket ? "ticket" : "manual");
  }

  async updateSessionGoal(
    id: string,
    patch: UpdateSessionGoalRequest,
    updatedBy: "agent" | "user",
  ): Promise<ChatSessionState> {
    const state = this.sessions.get(id);
    if (!state) throw new ChatSessionNotFoundError(id);
    if (state.archivedAt) throw new ChatSessionArchivedError(id);
    const secrets = this.allSecrets();
    const cleanText = (value: string | null | undefined, max: number): string | undefined => {
      if (value === null || value === undefined) return undefined;
      const redacted = redactOnboardingText(value, secrets).trim();
      return redacted ? redacted.slice(0, max) : undefined;
    };

    if (patch.clear) {
      delete state.sessionGoal;
    } else {
      const prev = state.sessionGoal;
      const goal =
        patch.goal !== undefined
          ? cleanText(patch.goal, 300)
          : prev?.goal;
      const planDocument =
        patch.planDocument !== undefined
          ? cleanText(patch.planDocument, 16_000)
          : prev?.planDocument;
      const steps: ChatPlanEntry[] =
        patch.steps !== undefined
          ? patch.steps
              .map((entry) => ({
                content: redactOnboardingText(entry.content, secrets).trim(),
                status: entry.status ?? "pending",
                ...(entry.priority ? { priority: entry.priority } : {}),
              }))
              .filter((entry) => entry.content.length > 0)
          : (prev?.steps ?? []).map((e) => ({ ...e }));

      const agentRevisedPlan =
        updatedBy === "agent" &&
        prev?.reviewStatus === "revision_requested" &&
        (patch.planDocument !== undefined || patch.steps !== undefined);
      const reviewStatus =
        patch.reviewStatus ??
        (agentRevisedPlan ? "pending" : prev?.reviewStatus ?? "pending");
      const reviewNote =
        patch.reviewNote !== undefined
          ? cleanText(patch.reviewNote, 2_000)
          : agentRevisedPlan
            ? undefined
            : prev?.reviewNote;

      if (!goal && !planDocument && steps.length === 0) {
        delete state.sessionGoal;
      } else {
        const next: SessionGoalState = {
          ...(goal ? { goal } : {}),
          ...(planDocument ? { planDocument } : {}),
          steps,
          reviewStatus,
          ...(reviewNote ? { reviewNote } : {}),
          updatedBy,
          updatedAt: new Date().toISOString(),
        };
        state.sessionGoal = next;
      }
    }

    this.bumpRevision(state);
    await this.persistSession(state);
    const snapshot = cloneState(state);
    this.emit({ type: "chat_session_updated", session: snapshot });
    return snapshot;
  }

  private async writeTitle(state: ChatSessionState, value: string, source: NonNullable<ChatSessionState["titleSource"]>): Promise<boolean> {
    const id = state.sessionId;
    while (this.moving.has(id)) await this.moving.get(id);
    if (!this.canRename(state)) return false;
    const current = state.titleSource ?? (legacyPrompt(state) || state.title === "New chat" ? "prompt" : "manual");
    if (source === "ticket" && current === "manual") return false;
    if (source === "generated" && current !== "prompt" && current !== "provider") return false;
    if (source === "provider" && current !== "prompt") return false;
    const title = redactOnboardingText(value, this.allSecrets()).replace(/\s+/g, " ").trim();
    if (!title) return false;
    state.title = title;
    state.titleSource = source;
    this.bumpRevision(state);
    await this.persistSession(state);
    if (this.canRename(state)) this.emit({ type: "chat_session_updated", session: cloneState(state) });
    return true;
  }

  private providerTitle(state: ChatSessionState, value: unknown): void {
    const title = cleanTitle(value);
    if (title && state.titleSource === "prompt") {
      void this.writeTitle(state, title, "provider").catch(() => undefined);
    }
  }

  private getSecretsForProvider(provider: ChatSessionProvider): string[] {
    return collectProviderSecretValues(provider, this.options.getConfig(), this.options.baseEnv)
      .concat(this.options.providerRegistry?.customSecrets(provider) ?? []);
  }

  /** For text that can come from a time when the chat ran on another provider. */
  private allSecrets(): string[] {
    return collectAllSecretValues(this.options.getConfig(), this.options.baseEnv)
      .concat(this.options.providerRegistry?.customSecrets() ?? []);
  }

  private sanitizeErrorText(provider: ChatSessionProvider, message: string): string {
    const redacted = redactOnboardingText(message, this.getSecretsForProvider(provider)).trim();
    return redacted.length <= 512 ? redacted : `${redacted.slice(0, 509)}...`;
  }

  private sessionFilePath(sessionId: string): string | null {
    if (!SAFE_ID_RE.test(sessionId)) return null;
    const candidate = join(this.sessionsDir, `${sessionId}.json`);
    return isPathInsideDir(this.sessionsDir, candidate) ? candidate : null;
  }

  /** The whole of a summary-only chat: its fields as held here, its transcript from the file. */
  private readDormant(fields: ChatSessionState): ChatSessionState {
    const file = this.sessionFilePath(fields.sessionId)!;
    const { session, rewindHistory } = parseChatFile(readFileSync(file, "utf8"), fields.sessionId);
    const full = { ...fields, messages: loadedMessages(session) };
    restoreJournal(full, rewindHistory);
    return full;
  }

  /** A copy to hand out. It does not keep a transcript that had to be read. */
  private view(state: ChatSessionState): ChatSessionState {
    const copy = cloneState(state);
    return this.dormant.has(state) ? this.readDormant(copy) : copy;
  }

  private hydrate(state: ChatSessionState): void {
    if (!this.dormant.has(state)) return;
    const full = this.readDormant(cloneState(state));
    state.messages = full.messages;
    restoreJournal(state, journal(full));
    this.dormant.delete(state);
  }

  private persistSession(state: ChatSessionState, beforeCommit?: () => void): Promise<void> {
    const filePath = this.sessionFilePath(state.sessionId);
    if (!filePath) return Promise.resolve();
    const fields = cloneState(state);
    // A summary-only chat takes its transcript from the file when its turn to write comes.
    const snapshot = this.dormant.has(state)
      ? null : { ...fields, rewindHistory: structuredClone(journal(state)) };
    const prev = this.sessionWriteQueues.get(state.sessionId) ?? Promise.resolve();
    const write = async () => {
      let data = snapshot;
      if (!data) {
        const full = this.readDormant(fields);
        data = { ...full, rewindHistory: structuredClone(journal(full)) };
      }
      await writeJsonAtomic0600(filePath, data, beforeCommit);
      if (data.archivedAt) {
        const stamp = await fileStamp(filePath).catch(() => null);
        if (stamp) await writeSummaryCache(filePath, stamp, data);
      }
    };
    const next = prev.then(write, write);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    const tracked = tail.finally(() => {
      if (this.sessionWriteQueues.get(state.sessionId) === tracked) {
        this.sessionWriteQueues.delete(state.sessionId);
      }
    });
    this.sessionWriteQueues.set(state.sessionId, tracked);
    return next;
  }

  private clearSessionPendingPermissions(sessionId: string, state: ChatSessionState): void {
    this.permissionEpoch.set(sessionId, (this.permissionEpoch.get(sessionId) ?? 0) + 1);
    let cleared = false;
    for (const [permId, entry] of this.pendingPermissions.entries()) {
      if (entry.request.sessionId === sessionId) {
        this.pendingPermissions.delete(permId);
        entry.resolve("deny");
        cleared = true;
      }
    }
    if (state.pendingPermissions.length > 0 || cleared) {
      state.pendingPermissions = [];
      if (state.status === "waiting_permission") {
        state.status = "running";
      }
    }
  }

  private contextDefaults = new Map<string, ContextDefault>();

  private contextKey(state: ChatSessionState, model = state.model): string {
    return JSON.stringify([state.provider, state.provider === "antigravity" ? agyBaseModel(model) : model]);
  }

  private recordUsage(state: ChatSessionState, run: ActiveTurnRun, usage: ChatSessionState["contextUsage"]) {
    if (run.cancelled || state.activeTurnId !== run.turnId || this.contextKey(state) !== run.contextKey) return;
    if (usage) {
      usage.applied = run.contextLimit ?? null;
      if (!run.contextLimit || state.provider !== "claude") usage.autoWindow = usage.window;
      if (run.contextLimit && state.provider !== "claude") {
        usage.window = Math.min(usage.window, run.contextLimit);
      }
    }
    if (!usage && !state.contextUsage) return;
    state.contextUsage = usage;
    this.emit({ type: "chat_context_updated", sessionId: state.sessionId, turnId: run.turnId,
      usage: usage ?? null, revision: this.bumpRevision(state) });
  }

  private async changeContext(state: ChatSessionState, change: NonNullable<UpdateChatSettingsRequest["contextChange"]>) {
    const { sessionId, contextUsage: usage } = state;
    if (this.sessions.get(sessionId) !== state || this.disposed || this.deleting.has(sessionId) ||
        this.moving.has(sessionId) || state.archivedAt || state.status === "waiting_for_quota" ||
        !usage || change.id !== usage.id || (!isBuiltinProvider(state.provider) && change.value !== "compact") || state.pendingProviderHandoff)
      throw new ChatSettingsHeldError("Context changed. Check the latest usage and try again.");
    const value = change.value;
    if (value === "compact") {
      if (!usage.compact || !state.nativeId || this.activeTurns.has(sessionId) || state.queue?.length)
        throw new ChatSettingsHeldError("Wait for this chat to finish before compacting.");
      const prompt = state.provider === "gemini" ? "/compress" : "/compact";
      const result = await this.startTurn(sessionId, { prompt }, { noWiderAccess: true, compact: true });
      return result.session;
    }
    if (value === null && !state.contextLimit && !usage.choices.length)
      throw new ChatSettingsHeldError("This provider does not support changing the compaction window.");
    if (value !== null && (!usage.choices.includes(value) || value <= usage.used))
      throw new ChatSettingsHeldError("Choose an available window larger than the current context.");
    const key = this.contextKey(state);
    const updated = new Map(this.contextDefaults);
    if (value === null) updated.delete(key);
    else updated.set(key, {
      limit: value,
      measured: usage.sourceModel ? {
        model: usage.sourceModel,
        account: state.nativeAccountId ?? null,
        capacity: Math.max(usage.window, ...usage.choices),
        autoWindow: usage.autoWindow,
      } : undefined,
    });
    await writeJsonAtomic0600(join(this.options.homeDir, "context-limits.json"), Object.fromEntries(updated));
    this.contextDefaults = updated;
    if (this.contextKey(state) === key && this.sessions.get(sessionId) === state) {
      state.contextLimit = value;
      await this.publishQueue(state);
    }
    return cloneState(state);
  }

  private applySettings(
    state: ChatSessionState,
    settings: ReturnType<typeof resolveSettings>,
  ): void {
    if (settings.mode !== state.mode) {
      // Clear session-scoped permission grants whenever mode changes (e.g., Ask -> Plan).
      this.allowedGrantsBySession.delete(state.sessionId);
    }
    const previousModel = this.contextKey(state);
    state.mode = settings.mode;
    // Antigravity names the effort in the model ID, which is also what the composer lists.
    state.model =
      state.provider === "antigravity"
        ? agyModelId(settings.model, settings.reasoningEffort)
        : settings.model;
    if (this.contextKey(state) !== previousModel) {
      delete state.contextUsage;
      delete state.contextLimit;
    }
    if (settings.speed !== state.speed) delete state.speedNotice;
    state.speed = settings.speed;
    state.reasoningEffort = settings.reasoningEffort;
    if (settings.sandboxMode === null || settings.sandboxMode === undefined) {
      delete state.sandboxMode;
    } else {
      state.sandboxMode = settings.sandboxMode;
    }
  }

  /**
   * Moves a chat to another provider, which starts a session of its own. Until it finishes a reply,
   * every turn starts over and hands it the conversation again.
   */
  private switchProvider(
    state: ChatSessionState,
    provider: ChatSessionProvider | undefined,
  ): (() => void) | undefined {
    if (!provider || provider === state.provider) {
      if (state.pendingProviderHandoff) {
        state.nativeId = null;
        state.nativeAccountId = null;
      }
      return undefined;
    }
    const { mode, model, reasoningEffort, nativeId, nativeAccountId, activeAccountId } = state;
    const before = {
      provider: state.provider,
      providerSources: state.providerSources,
      speed: state.speed,
      speedNotice: state.speedNotice,
      contextUsage: state.contextUsage,
      contextLimit: state.contextLimit,
      mode,
      model,
      reasoningEffort,
      nativeId,
      nativeAccountId,
      activeAccountId,
      pendingProviderHandoff: state.pendingProviderHandoff,
    };
    for (const message of state.messages) {
      if (message.role === "assistant") message.provider ??= state.provider;
    }
    this.allowedGrantsBySession.delete(state.sessionId);
    const source = this.options.providerRegistry?.source(provider);
    if (source) state.providerSources = { ...state.providerSources, [provider]: source };
    state.provider = provider;
    delete state.contextUsage;
    delete state.contextLimit;
    state.nativeId = null;
    state.nativeAccountId = null;
    state.activeAccountId = null;
    if (state.messages.some((message) => message.role !== "system")) state.pendingProviderHandoff = true;
    return () => {
      Object.assign(state, before);
    };
  }

  /**
   * Adds a line a plugin wants kept in the chat. The same key replaces that plugin's earlier line.
   * It is never sent to the model: hand-offs skip `system` messages.
   */
  async addPluginNote(
    sessionId: string,
    plugin: { id: string; name: string },
    note: { text: string; key?: string },
  ): Promise<void> {
    const state =
      this.sessions.get(sessionId) ?? (await this.hydrateImportedSessionIfPresent(sessionId));
    while (this.moving.has(sessionId)) await this.moving.get(sessionId);
    if (this.deleting.has(sessionId)) throw new ChatTurnConflictError(sessionId);
    if (this.disposed) throw new Error("Chat runtime is shutting down");
    if (!state || this.sessions.get(sessionId) !== state) throw new ChatSessionNotFoundError(sessionId);
    if (state.archivedAt) throw new ChatSessionArchivedError(sessionId);
    this.refuseShared(state.cwd);
    const line = note.text.replace(/\s+/g, " ").trim();
    const text = line.length > PLUGIN_NOTE_CHARS ? `${line.slice(0, PLUGIN_NOTE_CHARS - 1)}…` : line;
    if (!text) throw new Error("A note needs text");
    // A plugin id has no colon, so two plugins cannot arrive at the same id.
    const id = `note-${plugin.id}:${note.key ?? randomUUID()}`;
    const earlier = state.messages.find((message) => message.id === id);
    if (earlier) {
      // Saying again what is already saved writes and sends nothing.
      if (earlier.text === text && this.savedNotes.get(earlier) === text) return;
      earlier.text = text;
    } else {
      state.messages.push({
        id,
        role: "system",
        text,
        plugin,
        timestamp: new Date().toISOString(),
        streaming: false,
        toolCalls: [],
      });
      const notes = state.messages.filter((message) => message.plugin?.id === plugin.id);
      if (notes.length > PLUGIN_NOTES_KEPT) state.messages.splice(state.messages.indexOf(notes[0]!), 1);
    }
    const written = state.messages.find((message) => message.id === id)!;
    state.updatedAt = new Date().toISOString();
    this.bumpRevision(state);
    await this.persistSession(state);
    this.savedNotes.set(written, text);
    this.emit({ type: "chat_session_updated", session: cloneState(state) });
  }

  /** Saves new settings without a message, so a turn that something else starts cannot use old ones. */
  async updateSettings(
    sessionId: string,
    request: UpdateChatSettingsRequest,
    localOwner = false,
  ): Promise<ChatSessionState> {
    const state =
      this.sessions.get(sessionId) ?? (await this.hydrateImportedSessionIfPresent(sessionId));
    while (this.moving.has(sessionId)) await this.moving.get(sessionId);
    if (this.deleting.has(sessionId)) throw new ChatTurnConflictError(sessionId);
    if (this.disposed) throw new Error("Chat runtime is shutting down");
    if (!state || this.sessions.get(sessionId) !== state) throw new ChatSessionNotFoundError(sessionId);
    if (state.archivedAt) throw new ChatSessionArchivedError(sessionId);
    this.refuseShared(state.cwd, localOwner);
    if (state.status === "waiting_for_quota") {
      throw new ChatSettingsHeldError(
        "A reply is waiting for quota and keeps its settings. Cancel the wait to change them.",
      );
    }
    const settings = resolveSettings(state, request);
    this.requireProvider(state.provider, settings.mode, state);
    if (request.contextChange) {
      const change = request.contextChange;
      return this.serial("", () => this.changeContext(state, change));
    }
    // A reply that restarts, on another account for example, still has the mode it started with.
    const replying = state.status === "running" || state.status === "waiting_permission";
    if (replying && settings.mode !== (state.mode ?? "auto")) {
      throw new ChatSettingsHeldError(
        "A reply is running and keeps its access mode. Stop it or wait for it to finish.",
      );
    }
    this.applySettings(state, settings);
    state.updatedAt = new Date().toISOString();
    this.bumpRevision(state);
    await this.persistSession(state);
    this.emit({ type: "chat_session_updated", session: cloneState(state) });
    return cloneState(state);
  }

  /** Stops a turn that would run on an account without the chat's model. */
  private async requireModelOnAccount(
    provider: ProviderId,
    model: string | undefined,
    account: { kind: string; label: string },
    override: ProviderAccountLaunchOverride,
  ): Promise<void> {
    // The CLI's default login is where the composer's list comes from.
    if (!model || account.kind !== "isolated") return;
    const available = await this.options.modelsWithout?.(provider, override, model);
    if (available) throw new ModelNotOnAccountError(model, account.label, available);
  }

  private bumpRevision(state: ChatSessionState): number {
    state.revision = (state.revision ?? 0) + 1;
    return state.revision;
  }

  private emit(event: ChatRuntimeEvent): void {
    this.options.onEvent?.(event);
  }

  // Only the exact read receipt may advance a handoff past its saved revision.
  private readonly readRevisions = new WeakMap<ChatSessionState, number>();

  isReadOnlyAdvance(id: string, revision: number): boolean {
    const state = this.sessions.get(id);
    return !!state && state.revision === revision + 1 && this.readRevisions.get(state) === state.revision;
  }

  async markResultSeen(id: string): Promise<void> {
    while (this.moving.has(id)) await this.moving.get(id);
    if (this.deleting.has(id) || this.disposed) return;
    const state = this.sessions.get(id);
    if (!state || state.sidebarOutcome !== "done") return;
    delete state.sidebarOutcome;
    this.readRevisions.set(state, this.bumpRevision(state));
    // Do not reorder the sidebar when a user reads a result.
    void this.persistSession(state).catch(() => console.warn("Could not save chat read state"));
    this.emit({ type: "chat_session_updated", session: this.view(state) });
  }

  activityGroups(connected?: import("./device-state.js").DeviceState): import("@gomsoon/protocol").ActivityGroup[] {
    return [...this.activeTurns].flatMap(([sessionId,run]) => {
      const state = this.sessions.get(sessionId);
      if (!state || state.archivedAt || run.cancelled || state.activeTurnId !== run.turnId || this.options.sharing?.blocks(state.cwd)) return [];
      const rows = run.activity.rows(Date.now(),connected);
      return rows.length ? [{sessionId,rows}] : [];
    });
  }

  listSessions(): ChatSessionState[] {
    return [...this.sessions.values()]
      .filter((state) => !state.archivedAt)
      .map(cloneState)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  // Lightweight summaries without full message bodies for WebSocket hello snapshots.
  listSessionSummaries(): ChatSessionState[] {
    return this.summaries(false);
  }

  listSidebarSummaries(): ChatSessionState[] {
    return this.summaries(true);
  }

  private summaries(includeArchived: boolean): ChatSessionState[] {
    return [...this.sessions.values()]
      .filter((state) => !state.archivedAt || includeArchived)
      .map((state) => ({
        ...state,
        ...(state.sessionGoal
          ? {
              sessionGoal: {
                ...state.sessionGoal,
                planDocument: undefined,
                steps: state.sessionGoal.steps.map((e) => ({ ...e })),
              },
            }
          : {}),
        pendingPermissions: state.pendingPermissions.map((p) => ({ ...p })),
        messages: [],
      }))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  /** A loaded chat, without waiting for an imported one to be read from disk. */
  peekSession(sessionId: string): ChatSessionState | null {
    const state = this.sessions.get(sessionId);
    return state ? this.view(state) : null;
  }

  async moveSession(sessionId: string, request: MoveChatSessionRequest): Promise<ChatSessionState> {
    const state = this.sessions.get(sessionId) ?? await this.hydrateImportedSessionIfPresent(sessionId);
    if (this.disposed) throw new Error("Chat runtime is shutting down");
    if (!state || this.sessions.get(sessionId) !== state || !this.sessionFilePath(sessionId)) throw new ChatSessionNotFoundError(sessionId);
    if (this.blocksTurns(sessionId)) throw new ChatSessionArchivedError(sessionId);
    if (state.restartRecovery === "queued" || this.isBusy(sessionId)) throw new ChatTurnConflictError(sessionId);
    if (request.revision !== state.revision) throw new ChatRevisionConflictError(sessionId);
    const { projectId } = request;
    const next = { projectId, workspaceId: state.workspaceId, cwd: state.cwd };
    if (projectId !== null) {
      const target = this.options.resolveWorkspace(projectId);
      if (!target) throw new ChatWorkspaceNotFoundError(projectId);
      next.workspaceId = target.id;
      next.cwd = target.cwd;
    }
    const checkFolders = () => {
      if (state.cwd) this.refuseShared(state.cwd);
      if (next.cwd && next.cwd !== state.cwd) this.refuseShared(next.cwd);
      if (this.options.isRemoving?.(state.cwd) || this.options.isRemoving?.(next.cwd)) {
        throw new ChatFolderRemovingError(sessionId);
      }
      if (projectId === null) return;
      const target = this.options.resolveWorkspace(projectId);
      if (!target || target.archivedAt || target.cwd !== next.cwd ||
          !statSync(next.cwd, { throwIfNoEntry: false })?.isDirectory()) {
        throw new ChatWorkspaceNotFoundError(projectId);
      }
    };
    checkFolders();
    if (state.projectId === projectId && state.cwd === next.cwd) return cloneState(state);

    // Keep the old snapshot visible until the atomic rename succeeds. Mutations
    // waiting on this write must keep the same in-memory session reference.
    const changes = {
      ...next,
      newWorktreeOnSend: undefined,
      ...(state.cwd !== next.cwd ? { pendingDirectoryChange: true as const } : {}),
      updatedAt: new Date().toISOString(),
      revision: state.revision + 1,
    };
    // A pending Claude fork must never resume the full, pre-rewind transcript in a new folder.
    if (state.cwd !== next.cwd && journal(state)?.resumeAt) throw new ChatTurnConflictError(sessionId);
    const moved = { ...cloneState(state), ...changes };
    restoreJournal(moved, journal(state));
    const saving = this.persistSession(moved, checkFolders);
    // Other writers can proceed against the original state if this move fails.
    this.moving.set(sessionId, saving.catch(() => undefined));
    try {
      await saving;
      if (state.cwd !== next.cwd) this.allowedGrantsBySession.delete(sessionId);
      Object.assign(state, changes);
      refreshControls(state);
    } finally {
      this.moving.delete(sessionId);
    }
    this.emit({ type: "chat_session_updated", session: cloneState(state) });
    return cloneState(state);
  }

  private async rewindLaunch(state: ChatSessionState) {
    if (!isBuiltinProvider(state.provider)) throw new ChatProviderUnavailableError(state.provider);
    const override = state.nativeAccountId && this.accountManager
      ? await this.accountManager.prepareLaunchOverride(state.provider, state.nativeAccountId)
      : undefined;
    return this.resolveBinaryForProvider(state.provider, override);
  }

  async rewind(sessionId: string, request: RewindChatRequest): Promise<ChatSessionState> {
    const state = this.sessions.get(sessionId);
    if (!state || !this.sessionFilePath(sessionId)) throw new ChatSessionNotFoundError(sessionId);
    if (this.blocksTurns(sessionId)) throw new ChatSessionArchivedError(sessionId);
    if (this.disposed || this.isBusy(sessionId) ||
        (state.status !== "idle" && !((state.provider === "codex" || state.provider === "claude") && state.status === "error")) ||
        state.activeTurnId || state.restartRecovery ||
        state.queue?.length || state.deliveryUnknown || state.pendingSteers?.length ||
        state.pendingDirectoryChange || state.pendingProviderHandoff || state.pendingPermissions.length ||
        state.quotaWait || this.options.isRemoving?.(state.cwd)) throw new ChatTurnConflictError(sessionId);
    if (state.revision !== request.revision) throw new ChatRevisionConflictError(sessionId);
    this.refuseShared(state.cwd);
    this.launchDirectory(state);
    const save = async () => {
      const prepared = await prepareRewind(state, request, () => this.rewindLaunch(state));
      prepared.next.contextUsage = undefined;
      await this.persistSession(prepared.next);
      applyRewind(state, prepared);
      this.allowedGrantsBySession.delete(sessionId);
    };
    const saving = save();
    this.moving.set(sessionId, saving.catch(() => undefined));
    try {
      await saving;
    } finally {
      this.moving.delete(sessionId);
    }
    this.emit({ type: "chat_session_updated", session: cloneState(state) });
    return cloneState(state);
  }

  isBusy(sessionId: string): boolean {
    return this.activeTurns.has(sessionId) || this.archiving.has(sessionId) || this.moving.has(sessionId) || this.deleting.has(sessionId);
  }

  async deletionFolder(id: string): Promise<string | null> {
    const path = this.deletionCandidate(id);
    if (!path) return null;
    try {
      if ((await nestedRepositories(path)).length) return null;
    } catch {
      // A directory we cannot inspect could contain another project.
      return null;
    }
    return this.deletionCandidate(id) === path ? path : null;
  }

  private isSideChatOf(state: ChatSessionState, parentSessionId: string): boolean {
    return state.sideChat?.parentSessionId === parentSessionId;
  }

  /** Side chats attached to a parent chat share its lifecycle on archive and delete. */
  listSideChatIds(parentSessionId: string): string[] {
    const ids: string[] = [];
    for (const state of this.sessions.values()) {
      if (this.isSideChatOf(state, parentSessionId)) ids.push(state.sessionId);
    }
    return ids;
  }

  private deletionCandidate(id: string): string | null {
    const state = this.sessions.get(id);
    if (!state || this.activeTurns.has(id) || this.moving.has(id)) return null;
    const path = state.originalFolder?.path;
    if (!path || !this.options.folderInUse || this.options.folderInUse(path) || this.options.isRemoving?.(path)) {
      return null;
    }
    for (const other of this.sessions.values()) {
      if (other === state || this.isSideChatOf(other, id)) continue;
      if (other.workspaceId === privateWorkspaceId(id) || overlapsFolder(path, other.cwd) ||
          overlapsFolder(path, other.originalFolder?.path ?? "")) return null;
    }
    return verifiedOriginal(state, this.options.documentsDir);
  }

  async deleteSession(id: string, trash: boolean, deletedIds?: string[]): Promise<DeleteChatResult["outcome"]> {
    const file = this.sessionFilePath(id);
    const imported = !!this.options.resolveImportedSession?.(id);
    if (!file || (!this.sessions.has(id) && !imported)) throw new ChatSessionNotFoundError(id);
    if (this.deleting.has(id) || this.moving.has(id)) throw new ChatTurnConflictError(id);
    this.deleting.add(id);
    this.titleJobs.get(id)?.abort();
    try {
      const requested = trash && !imported ? this.deletionCandidate(id) : null;
      await this.cancelTurn(id, "user_cancel", undefined, true);
      await this.waitForIdle(id);
      await this.hydrating.get(id);
      await this.sessionWriteQueues.get(id);
      if (this.activeTurns.has(id)) throw new ChatTurnConflictError(id);
      for (const sideId of this.listSideChatIds(id)) {
        await this.deleteSession(sideId, false, deletedIds);
      }
      const state = this.sessions.get(id);
      // Children still verify their workspace against the original owner's identity.
      const originalFolder = [...this.sessions.values()].some(s => s !== state && s.workspaceId === privateWorkspaceId(id))
        ? state?.originalFolder : undefined;
      // First, so that no summary of a deleted chat can be left behind.
      await removeSummaryCache(file);
      if (originalFolder || imported) {
        await writeJsonAtomic0600(file, { deleted: true, imported, originalFolder });
        if (originalFolder) this.retained.set(id, originalFolder);
        if (imported) this.options.hideImport?.(id);
      } else {
        await unlink(file);
      }
      await unlink(file + ".reservation").catch(() => undefined);
      this.allowedGrantsBySession.delete(id);
      this.loopGuards.delete(id);
      this.claudePlanNativeId.delete(id);
      try {
        if (!trash) return "kept";
        if (!requested || requested !== await this.deletionFolder(id)) return "protected";
        // Do not yield between the last ownership check and the synchronous OS call.
        if (this.deletionCandidate(id) !== requested) return "protected";
        if (!this.options.moveToTrash) return "unavailable";
        try {
          this.options.moveToTrash(requested);
          return "trashed";
        } catch {
          return "unavailable";
        }
      } finally {
        this.sessions.delete(id);
        deletedIds?.push(id);
      }
    } finally {
      this.deleting.delete(id);
    }
  }

  /** Where every loaded chat works, archived ones too. */
  allSessions(): { sessionId: string; cwd: string }[] {
    return [...this.sessions.values()].map(({ sessionId, cwd }) => ({ sessionId, cwd }));
  }

  /** A chat as recorded. An imported one that is not open is read without opening it. */
  async readSession(sessionId: string): Promise<ChatSessionState | null> {
    const state = this.sessions.get(sessionId);
    return state ? this.view(state) : this.buildImportedTranscriptState(sessionId);
  }

  /**
   * The messages of a chat held here, for searching. An archived transcript is read and let go.
   * Null when the chat is not held here.
   */
  async readSearchMessages(id: string): Promise<ChatSessionState["messages"] | null> {
    const state = this.sessions.get(id);
    if (!state || this.deleting.has(id)) return null;
    if (this.dormant.has(state)) {
      // A chat deleted during the read is gone, not unreadable.
      const gone = () => this.sessions.get(id) !== state || this.deleting.has(id);
      let raw: string;
      try {
        raw = await readFile(this.sessionFilePath(id)!, "utf8");
      } catch (error) {
        if (gone()) return null;
        throw error;
      }
      if (gone()) return null;
      // A restore during the read makes what is held here the newer one.
      if (this.dormant.has(state)) return loadedMessages(parseChatFile(raw, id).session);
    }
    return state.messages.map((m) => ({ ...m, toolCalls: m.toolCalls.map((t) => ({ ...t })) }));
  }

  private refuseShared(folder: string, localOwner = false): void {
    if (localOwner && this.options.sharing?.allowsOwnerChat?.(folder)) return;
    if (this.options.sharing?.blocks(folder)) throw new ChatSharedError();
  }

  /** The visible turn can clear before its final writes have drained. */
  archiveTurnId(id: string): string | null {
    return this.activeTurns.get(id)?.turnId ?? this.sessions.get(id)?.activeTurnId ?? null;
  }

  /** Do not wait for a move or cancel a replacement turn under an earlier confirmation. */
  checkArchiveTurn(id: string, expected: string | null): void {
    const state = this.sessions.get(id);
    const turn = this.archiveTurnId(id);
    if (!state || state.archivedAt || this.moving.has(id) || this.deleting.has(id) ||
        (turn && turn !== expected)) {
      throw new ChatTurnConflictError(id);
    }
  }

  async archiveSession(sessionId: string, guard?: { revision: number; revoke: () => void }): Promise<void> {
    while (this.moving.has(sessionId)) await this.moving.get(sessionId);
    if (this.deleting.has(sessionId) || this.archiving.has(sessionId)) throw new ChatTurnConflictError(sessionId);
    const state = this.sessions.get(sessionId);
    if (!state) throw new ChatSessionNotFoundError(sessionId);
    if (guard) {
      if (state.revision !== guard.revision) throw new ChatRevisionConflictError(sessionId);
      if (this.isBusy(sessionId) || this.listSideChatIds(sessionId).some((sideId) => this.isBusy(sideId)) ||
          state.activeTurnId || state.pendingPermissions.length ||
          !["idle", "error", "failed", "closed"].includes(state.status) || state.queue?.length ||
          state.pendingSteers?.length || state.restartRecovery || state.quotaWait || state.deliveryUnknown ||
          state.pendingDirectoryChange || state.pendingProviderHandoff) throw new ChatTurnConflictError(sessionId);
      guard.revoke();
    }
    // Block admission without letting the turn's own final write archive a failed stop.
    const release = this.beginArchive(sessionId);
    this.titleJobs.get(sessionId)?.abort();
    try {
      await this.stopForArchive(sessionId);
      for (const sideId of this.listSideChatIds(sessionId)) {
        const side = this.sessions.get(sideId);
        if (side && !side.archivedAt && !this.archiving.has(sideId) && !this.deleting.has(sideId)) {
          await this.archiveSession(sideId);
        }
      }
      if (this.sessions.get(sessionId) !== state) throw new ChatSessionNotFoundError(sessionId);
      if (this.deleting.has(sessionId)) throw new ChatTurnConflictError(sessionId);
      const previous = state.archivedAt;
      state.archivedAt = new Date().toISOString();
      this.bumpRevision(state);
      try {
        await this.persistSession(state);
      } catch (error) {
        state.archivedAt = previous;
        throw error;
      }
      this.emit({ type: "chat_session_updated", session: this.view(state) });
    } finally {
      release();
    }
  }

  /** Imported chats may not have a runtime state yet. Lock the ID before any I/O. */
  beginArchive(id: string): () => void {
    if (this.archiving.has(id) || this.deleting.has(id) || this.moving.has(id)) {
      throw new ChatTurnConflictError(id);
    }
    this.archiving.add(id);
    return () => this.archiving.delete(id);
  }

  async stopForArchive(id: string): Promise<void> {
    await this.cancelTurn(id, "user_cancel", undefined, true);
    const run = this.activeTurns.get(id);
    if (!run) return;
    // A provider can acknowledge cancellation without ending its turn.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([run.promise, new Promise<void>(resolve => {
        timer = setTimeout(resolve, 2000);
      })]);
      if (this.activeTurns.has(id)) throw new ChatTurnConflictError(id);
    } finally {
      clearTimeout(timer);
    }
  }

  private blocksTurns(id: string): boolean {
    return this.archiving.has(id) || this.isArchived(id);
  }

  /** Archived by an agent, or, for an imported chat, by the user. */
  isArchived(sessionId: string): boolean {
    return Boolean(
      this.sessions.get(sessionId)?.archivedAt ||
        this.options.resolveImportedSession?.(sessionId)?.archivedAt,
    );
  }

  /** Lets a restored chat take turns again after an agent had archived it. */
  async unarchiveSession(sessionId: string): Promise<void> {
    while (this.moving.has(sessionId)) await this.moving.get(sessionId);
    if (this.deleting.has(sessionId)) throw new ChatTurnConflictError(sessionId);
    const state = this.sessions.get(sessionId);
    if (!state?.archivedAt) return;
    // Before the chat can take turns. A transcript that cannot be read leaves it archived.
    this.hydrate(state);
    const previous = state.archivedAt;
    state.archivedAt = undefined;
    this.bumpRevision(state);
    try {
      await this.persistSession(state);
    } catch (error) {
      state.archivedAt = previous;
      throw error;
    }
    await removeSummaryCache(this.sessionFilePath(sessionId)!).catch(() => undefined);
    this.emit({ type: "chat_session_updated", session: cloneState(state) });
  }

  /** Applies the ask-mode approval rules to a changing agent tool. */
  requestToolPermission(
    sessionId: string,
    info: {
      toolName: string;
      summary: string;
      command?: string;
      cwd?: string;
      input: string;
      rawInput: unknown;
      denyInfo?: { reason?: string };
    },
  ): Promise<PermissionDecision> {
    const state = this.sessions.get(sessionId);
    const run = this.activeTurns.get(sessionId);
    if (!state || !run || run.cancelled || (this.options.sharing?.shared(state.cwd) &&
        !(run.localOwner && this.options.sharing.allowsOwnerChat?.(state.cwd)))) return Promise.resolve("deny");
    return this.requestPermissionFromUser(state, run.turnId, "ask", info);
  }

  private readonly checkedHistory = new WeakMap<ChatSessionState, string>();
  private readonly retryHistory = new WeakSet<ChatSessionState>();
  private readonly checkingHistory = new WeakSet<ChatSessionState>();

  private async recoverRewindPoints(state: ChatSessionState): Promise<void> {
    const { sessionId, nativeId, revision } = state;
    if (this.disposed || (state.provider !== "codex" && state.provider !== "claude") || !isValidNativeSessionId(nativeId) ||
        state.archivedAt || this.isBusy(sessionId) || state.activeTurnId || state.pendingProviderHandoff ||
        state.pendingDirectoryChange || this.options.sharing?.blocks(state.cwd) ||
        this.checkedHistory.get(state) === nativeId || this.checkingHistory.has(state)) return;
    this.hydrate(state);
    if (!state.messages.some(m => m.role === "user" && !m.rewind)) return;
    this.checkingHistory.add(state);
    try {
      this.launchDirectory(state);
      const launch = await this.rewindLaunch(state);
      if (state.revision !== revision || this.disposed) return;
      const current = () => !this.disposed && state.revision === revision &&
        this.sessions.get(sessionId) === state && !this.isBusy(sessionId);
      const changed = state.provider === "codex"
        ? await recoverCodexAnchors(launch, state, current)
        : await recoverClaudeAnchors(launch.env["CLAUDE_CONFIG_DIR"]?.trim() || join(homedir(), ".claude"), state, current);
      if (!current()) return;
      this.checkedHistory.set(state, nativeId);
      if (changed) {
        this.bumpRevision(state);
        this.emit({ type: "chat_session_updated", session: cloneState(state) });
      }
    } catch {
      // Offline or older servers must not prevent opening a saved chat.
    } finally {
      this.checkingHistory.delete(state);
      if (state.revision !== revision && this.sessions.get(sessionId) === state) {
        if (this.activeTurns.has(sessionId)) this.retryHistory.add(state);
        else void this.recoverRewindPoints(state);
      }
    }
  }

  async getSession(sessionId: string): Promise<ChatSessionState | null> {
    const state = this.sessions.get(sessionId) ?? await this.hydrateImportedSessionIfPresent(sessionId);
    if (!state) return null;
    if (!this.dormant.has(state)) void this.recoverRewindPoints(state);
    return this.view(state);
  }

  private async hydrateImportedSessionIfPresent(
    sessionId: string,
  ): Promise<ChatSessionState | null> {
    if (this.deleting.has(sessionId)) return null;
    const already = this.sessions.get(sessionId);
    if (already) return already;

    const inflight = this.hydrating.get(sessionId);
    if (inflight) return inflight;

    const work = (async (): Promise<ChatSessionState | null> => {
      const state = await this.buildImportedTranscriptState(sessionId);
      // Re-check map after await so a concurrent create/hydrate never overwrites live state.
      const raced = this.sessions.get(sessionId);
      if (raced) return raced;
      if (!state) return null;
      state.followUpSettings = this.followUpSettings;
      this.sessions.set(sessionId, state);
      return state;
    })().finally(() => {
      this.hydrating.delete(sessionId);
    });

    this.hydrating.set(sessionId, work);
    return work;
  }

  private async buildImportedTranscriptState(sessionId: string): Promise<ChatSessionState | null> {
    const imported = this.options.resolveImportedSession?.(sessionId);
    if (!imported) return null;

    const transcript = await this.options.loadImportedTranscript?.(sessionId);
    const messages: ChatMessage[] = (transcript?.messages ?? []).map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
      timestamp: m.timestamp ?? imported.updatedAt,
      streaming: false,
      toolCalls: m.toolCalls.map((tc) => ({
        id: tc.id,
        name: tc.name,
        status: tc.status,
        summary: tc.summary,
      })),
    }));
    finalizeUnfinishedToolCalls(messages, { stampEndedAt: false });

    return ChatSessionStateSchema.parse({
      sessionId: imported.id,
      workspaceId: imported.workspaceId,
      projectId: imported.workspaceId,
      provider: imported.provider,
      nativeId: imported.nativeId,
      title: imported.title,
      cwd: imported.cwd,
      mode: defaultMode(imported.provider),
      status: "idle",
      revision: 1,
      activeTurnId: null,
      pendingPermissions: [],
      messages,
      importedAt: imported.importedAt ?? imported.updatedAt,
      transcriptTruncated: Boolean(imported.transcriptTruncated || transcript?.truncated),
      error: null,
      updatedAt: imported.updatedAt,
    });
  }

  private checkCommand(state: ChatSessionState, provider: string, confirmed?: string) {
    const current = this.options.providerRegistry?.commandVersion(provider);
    const previous = state.commandVersions?.[provider];
    if (current && previous && current !== previous && confirmed !== current)
      throw new CommandChangedError(current);
    return current;
  }

  /** Loading old transcripts never depends on the adapters installed today. */
  private requireProvider(provider: ChatSessionProvider, mode: PermissionMode, state?: ChatSessionState): void {
    if (isBuiltinProvider(provider)) return;
    const source = this.options.providerRegistry?.source(provider);
    const saved = state?.providerSources?.[provider];
    if (!source || (state && (state.provider === provider || saved !== undefined) && saved !== source) || this.options.getConfig().providers?.[provider]?.enabled === false) {
      throw new ChatProviderUnavailableError(provider);
    }
    if (!accessModesFor(provider).includes(mode)) {
      throw new ChatSettingsHeldError(
        accessModesFor(provider).length === 1 && accessModesFor(provider)[0] === "ask"
          ? `Provider '${provider}' only supports Ask mode.`
          : `Provider '${provider}' does not support '${mode}' mode.`,
      );
    }
  }

  private async forkSource(sessionId: string, messageId: string) {
    const source = this.sessions.get(sessionId) ?? await this.hydrateImportedSessionIfPresent(sessionId);
    if (!source || !source.cwd || !this.canRename(source) || this.moving.has(sessionId) ||
        this.options.isRemoving?.(source.cwd)) throw new ForkError("Open an active chat with a working folder.");
    this.refuseShared(source.cwd);
    const index = source.messages.findIndex(m => m.id === messageId);
    const point = source.messages[index];
    if (!point || point.streaming || point.omitted || point.role === "system" ||
        source.messages.slice(0, index).some(m => m.streaming)) {
      throw new ForkError("Select a completed message and try again.");
    }
    return { source, point, index };
  }

  async previewFork(sessionId: string, messageId: string, retry?: ForkRequest) {
    const { source, point } = await this.forkSource(sessionId, messageId);
    if (retry && this.options.resolveWorkspace(forkWorkspaceId(sessionId, source.cwd, retry))) {
      return retry.preview;
    }
    return forkPreview(source.cwd, point.forkCommit);
  }

  async fork(sessionId: string, request: ForkRequest,
    prepare: (cwd: string, preview: ForkPreview) => Promise<string>) {
    return this.serial("fork:" + request.requestId, async () => {
      const { messageId, requestId } = request;
      const { source, point, index } = await this.forkSource(sessionId, messageId);
      for (const state of this.sessions.values()) {
        if (state.forkedFrom?.requestId !== requestId) continue;
        if (state.forkedFrom.sessionId !== sessionId || state.forkedFrom.messageId !== messageId ||
            !this.canRename(state)) throw new ForkError("This request has already been used.");
        this.refuseShared(state.cwd);
        return cloneState(state);
      }
      const cwd = source.cwd;
      const messages = forkHistory(source.messages, index);
      const preview = await this.previewFork(sessionId, messageId, request);
      if (!isDeepStrictEqual(preview, request.preview) || source.cwd !== cwd || source.messages[index] !== point) {
        throw new ForkError("The starting point changed. Reopen the fork preview.");
      }
      this.refuseShared(cwd);
      this.requireProvider(source.provider, source.mode, source);
      const ids = messages.flatMap(message => message.attachments?.map(a => a.id) ?? []);
      const files = ids.length ? await this.attachments.resolve(sessionId, ids) : [];
      const workspaceId = await prepare(cwd, preview);
      if ((await this.forkSource(sessionId, messageId)).source !== source || source.cwd !== cwd || source.messages[index] !== point ||
          this.options.resolveWorkspace(workspaceId)?.cwd === cwd) throw new ForkError("Cannot isolate this chat.");
      const sourceSandbox = this.effectiveSandboxMode(source);
      return this.createSession({
        provider: source.provider, model: source.model, reasoningEffort: source.reasoningEffort,
        title: source.title.replace(/ · Fork$/, "").slice(0, 153) + " · Fork", mode: source.mode,
        sandboxMode: source.sandboxMode ?? (sourceSandbox === "workspace-write" ? "workspace-write" : undefined),
        workspaceId,
      }, { fork: { messages, files, source, from: { sessionId, messageId, requestId, title: source.title } } });
    });
  }

  async openSideChat(sessionId: string, request: OpenSideChatRequest): Promise<ChatSessionState> {
    if (this.disposed) throw new Error("Chat runtime is shutting down");
    const source = this.sessions.get(sessionId) ?? await this.hydrateImportedSessionIfPresent(sessionId);
    if (!source || this.sessions.get(sessionId) !== source) throw new ChatSessionNotFoundError(sessionId);
    if (this.deleting.has(sessionId) || this.archiving.has(sessionId)) throw new ChatTurnConflictError(sessionId);
    if (source.archivedAt) throw new ChatSessionArchivedError(sessionId);
    this.requireProvider(source.provider, source.mode, source);

    const messages: ChatMessage[] = [];
    for (const raw of source.messages) {
      if (raw.omitted) continue;
      if (raw.role === "assistant" && raw.streaming && !raw.text.trim() && !raw.toolCalls.length) continue;
      const copy = structuredClone(raw);
      delete copy.rewind;
      delete copy.steerAt;
      copy.streaming = false;
      messages.push(copy);
    }
    const ids = messages.flatMap((m) => m.attachments?.map((a) => a.id) ?? []);
    const files = ids.length ? await this.attachments.resolve(sessionId, ids) : [];
    const quote = request.quote.trim();
    const compact = quote.replace(/\s+/g, " ");
    const title = (compact.length > 48 ? compact.slice(0, 47) + "…" : compact) || "Side chat";
    return this.createSession(
      {
        provider: source.provider,
        model: source.model,
        reasoningEffort: source.reasoningEffort,
        title,
        mode: source.mode,
        sandboxMode: source.sandboxMode,
        workspaceId: source.projectId === null ? null : source.workspaceId,
      },
      {
        localOwner: true,
        sideChat: {
          messages,
          files,
          source,
          origin: {
            parentSessionId: source.sessionId,
            ...(request.messageId ? { messageId: request.messageId } : {}),
            quote,
            contextMessageCount: messages.length,
          },
        },
      },
    );
  }

  async createSession(
    request: Omit<CreateChatSessionRequest, "mode"> & { mode?: PermissionMode },
    origin: { parentSessionId?: string; localOwner?: boolean;
      fork?: { messages: ChatMessage[]; files: { path: string; id: string }[]; source: ChatSessionState; from: NonNullable<ChatSessionState["forkedFrom"]> };
      sideChat?: { messages: ChatMessage[]; files: { path: string; id: string }[]; source: ChatSessionState; origin: NonNullable<ChatSessionState["sideChat"]> } } = {},
  ): Promise<ChatSessionState> {
    if (this.disposed) {
      throw new Error("Chat runtime is shutting down");
    }
    const now = new Date().toISOString();
    const mode = supportedMode(request.provider, request.mode ?? defaultMode(request.provider));
    this.requireProvider(request.provider, mode);
    const source = this.options.providerRegistry?.source(request.provider);
    const sessionId = `chat-${randomUUID()}`;
    const parent = origin.parentSessionId ? this.sessions.get(origin.parentSessionId) : undefined;
    if (parent && this.deleting.has(parent.sessionId)) throw new ChatTurnConflictError(parent.sessionId);
    let workspaceId = request.workspaceId;
    let projectId = request.workspaceId;
    let cwd: string;
    if (origin.sideChat) {
      workspaceId = origin.sideChat.source.workspaceId;
      projectId = origin.sideChat.source.projectId ?? null;
      cwd = origin.sideChat.source.cwd;
    } else if (workspaceId === null) {
      workspaceId = privateWorkspaceId(sessionId);
      cwd = "";
    } else if (parent && ownsPrivateWorkspace(parent, workspaceId)) {
      // Only an agent started by a chat in this folder may inherit it.
      projectId = null;
      cwd = parent.cwd;
    } else {
      const workspace = this.options.resolveWorkspace(workspaceId);
      if (!workspace || workspace.archivedAt) throw new ChatWorkspaceNotFoundError(workspaceId);
      workspaceId = projectId = workspace.id;
      cwd = workspace.cwd;
    }
    if (cwd && this.options.isRemoving?.(cwd)) throw new ChatWorkspaceNotFoundError(workspaceId);
    if (cwd) this.refuseShared(cwd, origin.localOwner);

    const state: ChatSessionState = ChatSessionStateSchema.parse({
      sessionId,
      workspaceId,
      projectId,
      newWorktreeOnSend: projectId ? request.newWorktreeOnSend : undefined,
      createdAt: now,
      provider: request.provider,
      ...(source ? { providerSources: { [request.provider]: source } } : {}),
      nativeId: null,
      title: request.title ?? "New chat",
      titleSource: request.title ? "manual" : undefined,
      parentSessionId: origin.parentSessionId,
      cwd,
      model:
        request.provider === "antigravity"
          ? agyModelId(request.model, request.reasoningEffort)
          : request.model,
      reasoningEffort: request.reasoningEffort,
      mode,
      ...(request.sandboxMode ? { sandboxMode: request.sandboxMode } : {}),
      status: "idle",
      revision: 1,
      activeTurnId: null,
      pendingPermissions: [],
      messages: [],
      transcriptTruncated: false,
      error: null,
      updatedAt: now,
    });

    if (origin.fork) {
      const { from, messages, files, source: parentChat } = origin.fork;
      state.commandVersions = structuredClone(parentChat.commandVersions);
      state.providerSources = structuredClone(parentChat.providerSources);
      state.transcriptTruncated = parentChat.transcriptTruncated;
      state.forkedFrom = from;
      state.messages = messages;
      state.pendingProviderHandoff = true;
      if (files.length) {
        for (const file of files) {
          await cp(dirname(file.path), join(this.attachments.sessionDir(sessionId), file.id),
            { recursive: true, force: false, errorOnExist: true });
        }
      }
    } else if (origin.sideChat) {
      const { origin: sideOrigin, messages, files, source: parentChat } = origin.sideChat;
      state.commandVersions = structuredClone(parentChat.commandVersions);
      state.providerSources = structuredClone(parentChat.providerSources);
      state.transcriptTruncated = parentChat.transcriptTruncated;
      state.speed = parentChat.speed;
      state.activeAccountId = parentChat.activeAccountId ?? parentChat.nativeAccountId ?? null;
      state.sideChat = sideOrigin;
      state.messages = messages;
      state.pendingProviderHandoff = true;
      if (files.length) {
        for (const file of files) {
          await cp(dirname(file.path), join(this.attachments.sessionDir(sessionId), file.id),
            { recursive: true, force: false, errorOnExist: true });
        }
      }
    }
    state.followUpSettings = this.followUpSettings;
    if (!origin.fork && !origin.sideChat) this.sessions.set(sessionId, state);
    await this.persistSession(state);
    if (origin.sideChat) {
      const parentId = origin.sideChat.origin.parentSessionId;
      const currentParent = this.sessions.get(parentId);
      if (!currentParent || currentParent.archivedAt || this.deleting.has(parentId) || this.archiving.has(parentId)) {
        const file = this.sessionFilePath(sessionId);
        if (file) await unlink(file).catch(() => undefined);
        if (currentParent?.archivedAt) throw new ChatSessionArchivedError(parentId);
        throw new ChatTurnConflictError(parentId);
      }
    }
    if (origin.fork || origin.sideChat) this.sessions.set(sessionId, state);
    this.emit({ type: "chat_session_updated", session: cloneState(state) });
    return cloneState(state);
  }

  private async startChatWorktree(state: ChatSessionState): Promise<void> {
    try {
      if (!this.options.createChatWorktree) throw new Error("Worktrees unavailable");
      const workspace = await this.options.createChatWorktree(state.workspaceId);
      state.workspaceId = state.projectId = workspace.id;
      state.cwd = workspace.cwd;
      delete state.newWorktreeOnSend;
      this.allowedGrantsBySession.delete(state.sessionId);
      this.bumpRevision(state);
      await this.persistSession(state);
      this.emit({ type: "chat_session_updated", session: cloneState(state) });
    } catch (cause) {
      throw new ChatDirectoryError(cause, "Could not prepare the new worktree. The message was not sent.");
    }
  }

  private followUpSettings: FollowUpSettings = {
    behavior: "steer", sendKey: "enter",
  };
  private readonly followUpLocks = new Map<string, Promise<void>>();

  // Serialize admissions from multiple devices, never the lifetime of a provider turn.
  private async serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prior = this.followUpLocks.get(key);
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    this.followUpLocks.set(key, done);
    try {
      if (prior) await prior;
      return await work();
    } finally {
      release();
      if (this.followUpLocks.get(key) === done) this.followUpLocks.delete(key);
    }
  }

  private async publishQueue(state: ChatSessionState): Promise<void> {
    this.bumpRevision(state);
    await this.persistSession(state);
    this.emit({ type: "chat_session_updated", session: cloneState(state) });
  }

  getFollowUpSettings() {
    return { ...this.followUpSettings };
  }

  updateFollowUpSettings(change: Partial<FollowUpSettings>) {
    return this.serial("", () => this.writeFollowUpSettings(change));
  }

  // Both the legacy session action and Settings hold the global lock here.
  private async writeFollowUpSettings(change: Partial<FollowUpSettings>) {
    if (this.disposed) throw new Error("Chat runtime closed");
    const definedChange = Object.fromEntries(
      Object.entries(change).filter(([, value]) => value !== undefined),
    ) as Partial<FollowUpSettings>;
    const settings = FollowUpSettingsSchema.parse({ ...this.followUpSettings, ...definedChange });
    await writeJsonAtomic0600(join(this.options.homeDir, "follow-ups.json"), settings);
    this.followUpSettings = settings;
    for (const chat of this.sessions.values()) {
      chat.followUpSettings = settings;
      // Publishing one would mean reading its transcript. Restoring it publishes it.
      if (this.dormant.has(chat)) continue;
      this.bumpRevision(chat);
      this.emit({ type: "chat_session_updated", session: cloneState(chat) });
    }
    return this.getFollowUpSettings();
  }

  async followUp(id: string, action: FollowUpAction): Promise<ChatSessionState> {
    const stops = this.stopRequests.get(id);
    return this.serial(action.action === "settings" ? "" : id, async () => {
      const state = this.sessions.get(id);
      if (!state) throw new ChatSessionNotFoundError(id);
      if (this.disposed || this.deleting.has(id) || this.moving.has(id) || this.blocksTurns(id))
        throw new ChatTurnConflictError(id);
      if (action.action === "settings") {
        await this.writeFollowUpSettings(action);
      } else if (action.action === "resume") {
        if (!state.queue?.length || stops !== this.stopRequests.get(id)) throw new ChatTurnConflictError(id);
        await this.dispatchQueue(state, true);
      } else {
        const previous = state.queue;
        if (!previous?.some(item => item.id === action.id)) throw new ChatTurnConflictError(id);
        if (action.action === "edit" && !action.prompt &&
            !previous.find(item => item.id === action.id)?.attachmentIds?.length)
          throw new ChatTurnConflictError(id);
        state.queue = action.action === "delete"
          ? previous.filter(item => item.id !== action.id)
          : previous.map(item => item.id === action.id ? { ...item, prompt: action.prompt } : item);
        try { await this.publishQueue(state); }
        catch (error) { state.queue = previous; throw error; }
      }
      return cloneState(state);
    });
  }

  handoffContext(source: ChatSessionState, prompt: string, review: boolean): string {
    const secretValues = this.allSecrets();
    return review ? buildProviderHandoff({
      agentSecrets: this.options.providerRegistry?.customSecrets(),
      priorMessages: source.messages.slice(0, -2),
      currentUserPrompt: redactOnboardingText(prompt, secretValues),
      sessionGoal: source.sessionGoal,
      secretValues,
    }) : redactOnboardingText(prompt, secretValues);
  }

  sendTurn(sessionId: string, request: SendTurnRequest,
    options: { localOwner?: boolean; noWiderAccess?: boolean; recovery?: boolean; hookApplied?: boolean; autoReview?: boolean; onSavedReply?: (text: string, revision: number) => Promise<void> } = {},
  ): Promise<{ session: ChatSessionState; turnId: string }> {
    const state = this.sessions.get(sessionId);
    if (!state || options.recovery || (!request.behavior && !(options.noWiderAccess && state.queue?.length))) {
      return this.startTurn(sessionId, request, options);
    }
    const stops = this.stopRequests.get(sessionId);
    return this.serial(sessionId, async () => {
      const duplicate = this.findSentTurn(state, request.clientRequestId);
      if (duplicate) return duplicate;
      const run = this.activeTurns.get(sessionId);
      if (stops !== this.stopRequests.get(sessionId)) throw new ChatTurnStoppedError(sessionId);
      if (!run && !state.queue?.length) return this.startTurn(sessionId, request, options);
      if (this.disposed || this.sessions.get(sessionId) !== state || this.deleting.has(sessionId) ||
          this.moving.has(sessionId) || this.blocksTurns(sessionId) || run?.cancelled)
        throw new ChatTurnConflictError(sessionId);
      this.refuseShared(state.cwd);
      if (request.seen && request.seen.provider !== state.provider)
        throw new ChatMovedError(state.mode ?? "auto", request.mode ?? "auto");
      const settings = resolveSettings(state, request);
      this.requireProvider(request.provider ?? state.provider, settings.mode, state);
      this.checkCommand(state, request.provider ?? state.provider, request.confirmedCommand);
      if (ACCESS_RANK[settings.mode] > ACCESS_RANK[state.mode ?? "auto"])
        throw new ChatAccessChangedError(state.mode ?? "auto", settings.mode);
      const id = request.clientRequestId ?? randomUUID();
      const hold = request.attachmentIds?.length
        ? await this.attachments.reserve(sessionId, request.attachmentIds) : undefined;
      const previous = state.queue;
      const previousSources = state.providerSources;
      const source = request.provider && this.options.providerRegistry?.source(request.provider);
      const willDispatch =
        stops === this.stopRequests.get(sessionId) &&
        (!run || request.behavior !== "queue" || (!this.activeTurns.has(sessionId) &&
          state.status === "idle" && !state.queuePaused));
      try {
        if (stops !== this.stopRequests.get(sessionId) || this.sessions.get(sessionId) !== state)
          throw new ChatTurnStoppedError(sessionId);
        if (request.provider && source) state.providerSources = { ...previousSources, [request.provider]: source };
        state.queue = [...(previous ?? []), { ...request, id, clientRequestId: id }];
        if (!willDispatch) await this.publishQueue(state);
      } catch (error) {
        state.queue = previous;
        state.providerSources = previousSources;
        hold?.release();
        throw error;
      }
      await hold?.commit().catch(() => undefined);
      if (willDispatch) {
        await this.dispatchQueue(state, true, id);
        if (this.sessions.get(sessionId) === state && state.queue?.some(item => item.id === id)) {
          await this.publishQueue(state);
        }
      }
      return { session: cloneState(state), turnId: `turn-${id}` };
    });
  }

  private async dispatchQueue(state: ChatSessionState, immediate: boolean, submittedId?: string): Promise<void> {
    const id = state.sessionId;
    const queue = state.queue;
    if (!queue?.length || this.disposed || this.sessions.get(id) !== state ||
        this.deleting.has(id) || this.moving.has(id) || this.blocksTurns(id) ||
        (!immediate && (state.queuePaused || this.activeTurns.has(id)))) return;
    const stops = this.stopRequests.get(id);
    const first = queue[0]!;
    const group: typeof queue = [];
    const files = new Set<string>();
    const key = (item: typeof first) => JSON.stringify([item.provider ?? state.provider, resolveSettings(state, item)]);
    for (const item of queue) {
      if (key(item) !== key(first) || files.size + (item.attachmentIds?.length ?? 0) > MAX_ATTACHMENTS_PER_MESSAGE) break;
      group.push(item);
      for (const file of item.attachmentIds ?? []) files.add(file);
    }
    const prompt = group.map(item => item.prompt).filter(Boolean).join("\n\n");
    const run = this.activeTurns.get(id);
    if (run?.saving) await run.saving;
    if (run?.cancelled || stops !== this.stopRequests.get(id)) return;
    const previousReceipts = state.followUpReceipts;
    const take = () => {
      state.queue = queue.slice(group.length);
      state.queuePaused = false;
      state.followUpReceipts = [...(previousReceipts ?? []), ...group.map(item => item.id)];
    };
    const restore = () => {
      state.queue = queue;
      state.followUpReceipts = previousReceipts;
      state.queuePaused = true;
    };
    const restoreAfterBlock = () => {
      state.followUpReceipts = previousReceipts;
      state.queue = submittedId ? queue.filter(item => item.id !== submittedId) : queue;
      state.queuePaused = state.queue.length > 0;
    };
    let effectivePrompt = prompt;
    let promptHookRan = false;
    try {
      this.requireProvider(first.provider ?? state.provider, resolveSettings(state, first).mode, state);
      const same = key(first) === key({ id: "", prompt: "" });
      if (run && this.activeTurns.get(id) === run && state.activeTurnId && state.status !== "idle" && state.status !== "error") {
        if (run.waitingForQuota && !run.input) return;
        // Do not interrupt a live turn for a queued request whose target has gone stale.
        if (first.seen && first.seen.provider !== state.provider)
          throw new ChatMovedError(state.mode ?? "auto", first.mode ?? "auto");
        this.refuseShared(state.cwd);
        const attached = files.size ? await this.attachments.resolve(id, [...files]) : [];
        if (stops !== this.stopRequests.get(id) || run.cancelled) return;
        if (this.options.pluginHooks) {
          const { mode: resolvedMode } = resolveSettings(state, first);
          const intercepted = await this.options.pluginHooks.beforePromptSend({
            agent: {
              id: state.sessionId,
              workspaceId: state.workspaceId,
              directory: state.cwd,
              provider: first.provider ?? state.provider,
              title: state.title,
              mode: resolvedMode,
            },
            prompt,
            attachmentCount: attached.length,
          });
          if (this.disposed || this.sessions.get(id) !== state || stops !== this.stopRequests.get(id) || run.cancelled || state.queue !== queue) return;
          if (intercepted.blocked) {
            restoreAfterBlock();
            await this.publishQueue(state).catch(() => undefined);
            throw new ChatPromptBlockedError(
              intercepted.reason || "Prompt blocked by plugin",
              intercepted.blockedBy,
            );
          }
          effectivePrompt = intercepted.prompt;
          promptHookRan = true;
        }
        const text = withAttachedFiles(effectivePrompt, attached.map(file => file.path));
        if (state.pendingPermissions.length) this.clearSessionPendingPermissions(id, state);
        const waiting = run.waitingForQuota && same;
        const steer = same && !files.size && run.steer;
        if (waiting || steer) {
          // Persist the claim before writing to a live process. A crash or lost reply
          // must never let automatic draining inject the same instruction twice.
          take();
          const message: ChatMessage = { id: `msg-${first.id}`, role: "user", text: effectivePrompt,
            timestamp: new Date().toISOString(), streaming: false, toolCalls: [],
            ...(attached.length ? { attachments: attached.map(toChatAttachment) } : {}) };
          const assistant = state.messages.findLastIndex(m => m.streaming && m.role === "assistant");
          const reply = state.messages[assistant];
          if (reply && !waiting) {
            message.steerAt = {
              replyId: reply.id, text: reply.text.length,
              tools: reply.toolCalls.length, lastThoughtId: reply.thoughts?.at(-1)?.id,
              openBlock: run.streamingBlock,
            };
          }
          state.messages.splice(assistant < 0 ? state.messages.length : assistant, 0, message);
          const unknownBefore = state.deliveryUnknown;
          // Persist uncertainty only on disk until the provider acknowledges delivery.
          try {
            await this.persistSession({ ...state, deliveryUnknown: true });
          } catch (error) {
            state.messages = state.messages.filter(m => m !== message);
            throw error;
          }
          let result: "accepted" | "unsupported" | "unknown" = "unsupported";
          if (!run.cancelled && this.activeTurns.get(id) === run) {
            if (run.waitingForQuota && run.input) result = "accepted";
            else if (steer && steer === run.steer) {
              const answer = steer(text).catch(() => "unknown" as const);
              // Claude can acknowledge only after a long tool call. Antigravity
              // acknowledges at prompt end. Neither may block the next submission.
              if (state.provider === "claude" || state.provider === "antigravity") {
                const early = await Promise.race([answer, new Promise<null>(resolve => setTimeout(() => resolve(null), 100))]);
                if (!early) {
                  state.pendingSteers = [...(state.pendingSteers ?? []), first.id];
                  void answer.then(outcome => this.serial(id, async () => {
                    if (this.sessions.get(id) !== state || this.deleting.has(id)) return;
                    state.pendingSteers = state.pendingSteers?.filter(item => item !== first.id);
                    if (outcome !== "accepted") {
                      state.deliveryUnknown = true;
                      state.queuePaused = true;
                    }
                    await this.publishQueue(state);
                  })).catch(() => console.warn("Could not save steering acknowledgement"));
                  await this.publishQueue(state);
                  return;
                }
                result = early;
              } else result = await answer;
            }
          }
          state.deliveryUnknown = result === "unknown" || (result === "unsupported" && unknownBefore);
          if (result !== "unsupported") {
            if (result === "accepted" && run.input) {
              run.input.prompt += "\n\n" + text;
              if (run.input.request) run.input.request += "\n\n" + text;
            }
            if (result === "unknown") state.queuePaused = true;
            await this.publishQueue(state);
            return;
          }
          state.messages = state.messages.filter(m => m !== message);
          restore();
          if (run.cancelled) { await this.publishQueue(state); return; }
        }
        await this.cancelTurn(id, "new_message", run.turnId, true);
      }
      if (run) await run.promise;
      if (stops !== this.stopRequests.get(id) || this.disposed) {
        state.queuePaused = true;
        await this.publishQueue(state);
        return;
      }
      take();
      // A steer can arrive before the CLI has returned a resumable session ID.
      // Rebuild context from the transcript in that case, just as on crash recovery.
      await this.startTurn(id, { ...first, prompt: effectivePrompt, attachmentIds: [...files] }, {
        noWiderAccess: true, claimed: true, recovery: !!run && !state.nativeId, hookApplied: promptHookRan,
      });
    } catch (error) {
      if (error instanceof ChatPromptBlockedError) {
        restoreAfterBlock();
      } else {
        if (!state.messages.some(m => m.id === `msg-${first.id}`)) restore();
        state.queuePaused = true;
      }
      if (this.sessions.get(id) === state) await this.publishQueue(state);
      throw error;
    }
  }

  private async startTurn(
    sessionId: string,
    request: SendTurnRequest,
    /** Set for a message that must not widen the chat's access; only a settings change does that. */
    options: { localOwner?: boolean; noWiderAccess?: boolean; onSavedReply?: (text: string, revision: number) => Promise<void>; recovery?: boolean; hookApplied?: boolean; claimed?: boolean; compact?: boolean; autoReview?: boolean } = {},
  ): Promise<{ session: ChatSessionState; turnId: string }> {
    if (this.disposed) {
      throw new Error("Chat runtime is shutting down");
    }
    // A stop or archive that arrives while this message waits stops the message too.
    const stopsBefore = this.stopRequests.get(sessionId) ?? 0;
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = (await this.hydrateImportedSessionIfPresent(sessionId)) ?? undefined;
    }
    if (this.disposed) {
      throw new Error("Chat runtime is shutting down");
    }
    if (!state) {
      throw new ChatSessionNotFoundError(sessionId);
    }
    if (options.localOwner && state.cwd && this.options.sharing?.blocks(state.cwd)) {
      this.refuseShared(state.cwd, true);
      await this.options.sharing.trackOwnerChat?.(state.cwd, sessionId);
      if (this.disposed || this.sessions.get(sessionId) !== state) throw new ChatTurnConflictError(sessionId);
    }
    // No await when there is nothing to wait for: two copies must not both pass the checks below.
    const copySaving = () => this.savingCopy(sessionId, request.clientRequestId);
    while (copySaving()) await copySaving();
    const alreadySent = options.claimed ? null : this.findSentTurn(state, request.clientRequestId);
    if (alreadySent) return alreadySent;
    if (this.blocksTurns(sessionId)) throw new ChatSessionArchivedError(sessionId);
    const folder = this.options.resolveWorkspace(state.workspaceId)?.cwd;
    if (this.options.isRemoving?.(state.cwd) || (folder && this.options.isRemoving?.(folder))) {
      throw new ChatFolderRemovingError(sessionId);
    }
    if (state.cwd) this.refuseShared(state.cwd, options.localOwner);
    const chat = state;
    const refuseWiderAccess = (): void => {
      const current = chat.mode ?? "auto";
      const { mode } = resolveSettings(chat, request);
      this.requireProvider(request.provider ?? chat.provider, mode, chat);
      this.checkCommand(chat, request.provider ?? chat.provider, request.confirmedCommand);
      const { seen } = request;
      const moves = Boolean(request.provider && request.provider !== chat.provider);
      if (seen && (seen.provider !== chat.provider || (moves && seen.mode !== current))) {
        throw new ChatMovedError(current, mode);
      }
      if (!options.noWiderAccess) return;
      // Modes of two providers do not match up, so the one picked along with the new provider
      // counts, as long as it was picked for the access the chat still has.
      if (moves && seen && request.mode) return;
      if (ACCESS_RANK[mode] > ACCESS_RANK[current]) throw new ChatAccessChangedError(current, mode);
    };
    // Checked before anything a refused message must leave alone, such as a quota wait.
    refuseWiderAccess();
    let files: StoredAttachment[] = [];
    // Keeps the files from removal. Until the message is saved, every exit gives them back.
    let hold: AttachmentHold | undefined;
    try {
      if (request.attachmentIds?.length) {
        // Reserved before anything yields, so a remove from the composer cannot win the race.
        hold = await this.attachments.reserve(sessionId, request.attachmentIds);
        files = await this.attachments.resolve(sessionId, request.attachmentIds);
        // Reading the files yields, so the same message may have gone through meanwhile.
        while (copySaving()) await copySaving();
        const sentWhileReading = options.claimed ? null : this.findSentTurn(state, request.clientRequestId);
        if (sentWhileReading) {
          hold.release();
          return sentWhileReading;
        }
        if (this.disposed) throw new Error("Chat runtime is shutting down");
      }
      const existingRun = this.activeTurns.get(sessionId);
      if (existingRun) {
        // Clients already see this turn as finished; it is only being saved.
        const finished = state.status === "idle" || state.status === "error";
        if (existingRun.waitingForQuota || existingRun.cancelled || finished) {
          if (existingRun.waitingForQuota && !existingRun.cancelled) {
            // Sending a new user message while waiting_for_quota cancels the wait immediately.
            await this.cancelTurn(sessionId, "new_message");
          }
          await existingRun.promise.catch(() => undefined);
          if (this.disposed) {
            throw new Error("Chat runtime is shutting down");
          }
          while (copySaving()) await copySaving();
          const sentMeanwhile = this.findSentTurn(state, request.clientRequestId);
          if (sentMeanwhile) {
            hold?.release();
            return sentMeanwhile;
          }
          if (this.activeTurns.has(sessionId)) {
            throw new ChatTurnConflictError(sessionId);
          }
        } else {
          throw new ChatTurnConflictError(sessionId);
        }
      }
      if ((this.stopRequests.get(sessionId) ?? 0) !== stopsBefore) {
        throw new ChatTurnStoppedError(sessionId);
      }
      if (this.deleting.has(sessionId) || this.moving.has(sessionId) || this.sessions.get(sessionId) !== state) throw new ChatTurnConflictError(sessionId);
      // The mode may have changed while this message waited.
      refuseWiderAccess();
      // Run beforePromptSend before allocating a worktree or private folder so a blocked prompt leaves nothing behind.
      if (this.options.pluginHooks && !options.hookApplied && !options.compact) {
        const { mode: resolvedMode } = resolveSettings(state, request);
        const intercepted = await this.options.pluginHooks.beforePromptSend({
          agent: {
            id: state.sessionId,
            workspaceId: state.workspaceId,
            directory: state.cwd,
            provider: request.provider ?? state.provider,
            title: state.title,
            mode: resolvedMode,
          },
          prompt: request.prompt,
          attachmentCount: files.length,
        });
        if (intercepted.blocked) {
          throw new ChatPromptBlockedError(
            intercepted.reason || "Prompt blocked by plugin",
            intercepted.blockedBy,
          );
        }
        if (intercepted.prompt !== request.prompt) {
          request = { ...request, prompt: intercepted.prompt };
        }
        // Re-verify all turn guards after yielding to plugin hook execution.
        if (this.disposed) throw new Error("Chat runtime is shutting down");
        if ((this.stopRequests.get(sessionId) ?? 0) !== stopsBefore) {
          throw new ChatTurnStoppedError(sessionId);
        }
        if (this.deleting.has(sessionId) || this.moving.has(sessionId) || this.sessions.get(sessionId) !== state) {
          throw new ChatTurnConflictError(sessionId);
        }
        if (this.blocksTurns(sessionId)) throw new ChatSessionArchivedError(sessionId);
        while (copySaving()) await copySaving();
        const sentDuringHook = options.claimed ? null : this.findSentTurn(state, request.clientRequestId);
        if (sentDuringHook) {
          hold?.release();
          return sentDuringHook;
        }
        if (this.activeTurns.has(sessionId)) {
          throw new ChatTurnConflictError(sessionId);
        }
        refuseWiderAccess();
      }
      const folderChoice = request.firstFolder;
      if (folderChoice && (!state.newWorktreeOnSend || folderChoice.workspaceId !== state.workspaceId)) {
        throw new ChatDirectoryError(null, "The chat folder changed. Check the folder before sending again.");
      }
      if (folderChoice?.target === "main") {
        delete state.newWorktreeOnSend;
      } else if (state.newWorktreeOnSend) {
        // The original project may have been shared while this message waited.
        this.refuseShared(state.cwd);
        // Use the move lock so a second send cannot allocate another checkout.
        const start = this.startChatWorktree(state);
        this.moving.set(sessionId, start.catch(() => undefined));
        try {
          await start;
        } finally {
          this.moving.delete(sessionId);
        }
        if (this.disposed || (this.stopRequests.get(sessionId) ?? 0) !== stopsBefore) {
          throw new ChatTurnStoppedError(sessionId);
        }
        if (this.blocksTurns(sessionId)) throw new ChatSessionArchivedError(sessionId);
        refuseWiderAccess();
      }
      if (isPrivateWorkspace(state)) {
        try {
          if (state.cwd) {
            verifyPrivateFolder(state, this.sessions, this.retained);
          } else {
            const title = state.title === "New chat" ? deriveTitle(request.prompt || files[0]!.name) : state.title;
            const file = this.sessionFilePath(sessionId);
            if (!file) throw new Error("Invalid draft ID");
            allocatePrivateFolder(state, title, file + ".reservation", this.options.isRemoving, this.options.documentsDir);
          }
        } catch (error) {
          throw new ChatDirectoryError(error);
        }
      }
      // Check the final folder after any worktree creation, just before taking the turn.
      this.refuseShared(chat.cwd, options.localOwner);
    } catch (err) {
      hold?.release();
      throw err;
    }

    const { mode, model, reasoningEffort, speed, sandboxMode } = resolveSettings(state, request);

    const now = new Date().toISOString();
    // Both IDs derive from the request, so the saved transcript itself marks a request as handled.
    const requestId = request.clientRequestId ?? randomUUID();
    const turnId = `turn-${requestId}`;

    const firstMessage = state.messages.every((m) => m.plugin);
    const task = taskText(request.prompt);
    const needsTitle = state.title === "New chat" && !state.titleSource;
    if (needsTitle && (task || files.length)) {
      state.title = deriveTitle(task || files[0]!.name);
      state.titleSource = "prompt";
    }
    const hasFiles = files.length > 0 || state.messages.some((m) => m.attachments?.length);

    const userMessage: ChatMessage = {
      id: `msg-${requestId}`,
      role: "user",
      text: request.prompt,
      timestamp: now,
      streaming: false,
      toolCalls: [],
      ...(files.length ? { attachments: files.map(toChatAttachment) } : {}),
    };
    const priorJournal = journal(state);
    const previousUndo = priorJournal?.undo;
    if (priorJournal) delete priorJournal.undo;
    const undoSwitch = this.switchProvider(state, request.provider);
    const previousVersions = state.commandVersions;
    const version = this.options.providerRegistry?.commandVersion(state.provider);
    if (version) {
      if (previousVersions?.[state.provider] && previousVersions[state.provider] !== version) {
        this.allowedGrantsBySession.delete(sessionId);
        state.nativeId = null;
        state.pendingProviderHandoff = true;
      }
      state.commandVersions = { ...previousVersions, [state.provider]: version };
    }
    refreshControls(state);
    const assistantMessage: ChatMessage = {
      id: `msg-${randomUUID()}`,
      role: "assistant",
      text: "",
      timestamp: now,
      startedAt: now,
      streaming: true,
      provider: state.provider,
      toolCalls: [],
      // Says that the text is the reply's own, whatever it starts with.
      hostError: false,
    };

    const previousRecovery = state.restartRecovery;
    if (!options.recovery) delete state.deliveryUnknown;
    this.recoveryQueue.delete(state);
    delete state.restartRecovery;
    if (state.loopPause) {
      const resolvedPauseId = state.loopPause.id;
      state.loopPause = null;
      this.getLoopGuard(sessionId).reset();
      this.emit({
        type: "chat_loop_resolved",
        sessionId,
        pauseId: resolvedPauseId,
        action: "resumed",
        revision: state.revision,
      });
    } else {
      this.getLoopGuard(sessionId).reset();
    }
    this.applySettings(state, { mode, model, reasoningEffort, speed, sandboxMode });
    delete state.errorAccountLabel;
    state.status = "running";
    delete state.sidebarOutcome;
    state.activeTurnId = turnId;
    state.quotaWait = null;
    state.error = null;
    state.updatedAt = now;
    state.messages.push(userMessage, assistantMessage);
    this.bumpRevision(state);

    // Reserve active turn slot synchronously BEFORE any await, backed by a real deferred promise
    // so dispose() cannot race past initial persistSession.
    let resolveRunDeferred!: () => void;
    const deferredRunPromise = new Promise<void>((resolve) => {
      resolveRunDeferred = resolve;
    });
    let saved!: () => void;
    if (state.contextLimit === undefined) state.contextLimit = this.contextDefaults.get(this.contextKey(state))?.limit ?? null;
    const run: ActiveTurnRun = {
      activity: new TurnActivity(this.activityDevices),
      turnId,
      localOwner: options.localOwner,
      compact: options.compact,
      autoReview: options.autoReview,
      contextKey: this.contextKey(state),
      previousReading: state.contextUsage?.id,
      contextLimit: state.contextLimit,
      saving: new Promise<void>((resolve) => {
        saved = () => {
          run.saving = undefined;
          resolve();
        };
      }),
      cancelled: false,
      cancelReason: "user_cancel",
      waitingForQuota: false,
      abortController: new AbortController(),
      promise: deferredRunPromise,
      ...(hasFiles
        ? { attachments: turnAttachments(this.attachments.sessionDir(sessionId), files) }
        : {}),
    };
    this.activeTurns.set(sessionId, run);

    // The turn never ran. Drops its messages, so that a retry with the same ID starts it.
    const dropTurn = (status: "idle" | "error"): void => {
      if (this.activeTurns.get(sessionId) === run) {
        this.activeTurns.delete(sessionId);
      }
      state.status = status;
      state.activeTurnId = null;
      state.quotaWait = null;
      state.messages = state.messages.filter((m) => m !== userMessage && m !== assistantMessage);
      state.commandVersions = previousVersions;
      undoSwitch?.();
      if (priorJournal && previousUndo) priorJournal.undo = previousUndo;
      refreshControls(state);
      delete state.restartRecovery;
      if (previousRecovery) state.restartRecovery = previousRecovery === "queued" ? "manual" : previousRecovery;
      this.bumpRevision(state);
      hold?.release();
    };
    try {
      if (state.cwd && existsSync(join(state.cwd, ".git"))) userMessage.forkCommit = await headAt(state.cwd);
      await this.persistSession(state);
      if (firstMessage && state.originalFolder) {
        const file = this.sessionFilePath(sessionId);
        if (file) await unlink(file + ".reservation").catch(() => undefined);
      }
      const generate = this.options.generateNames;
      const provider = state.provider;
      if (isBuiltinProvider(provider) && (firstMessage || needsTitle) && generate && task) {
        const nameBranch = this.options.resolveWorkspace(state.workspaceId)?.pendingBranch
          ? await this.options.prepareBranchNaming?.(state.workspaceId).catch(() => null) : null;
        if (nameBranch || state.titleSource === "prompt") {
          run.onFirstLaunch = (launch) => {
            delete run.onFirstLaunch;
            const prompt = redactOnboardingText(request.prompt, this.allSecrets());
            if (!this.canRename(state)) return;
            const job = new AbortController();
            this.titleJobs.set(sessionId, job);
            const signal = AbortSignal.any([job.signal, this.naming.signal]);
            const names = generate(provider, launch, prompt, signal, !!nameBranch);
            // The branch guard can decline a rename. The chat still needs its own title.
            nameBranch?.(async (branchSignal) => {
              const stop = () => job.abort();
              branchSignal.addEventListener("abort", stop, { once: true });
              try {
                const { branch } = await names;
                return signal.aborted || branchSignal.aborted ? "" : branch ?? "";
              } finally {
                branchSignal.removeEventListener("abort", stop);
              }
            });
            void names.then(async ({ title }) => {
              if (needsTitle && title && !signal.aborted) await this.writeTitle(state, title, "generated");
            }).catch(() => undefined).finally(() => this.titleJobs.delete(sessionId));
          };
        }
      }
      // The saved message lists the files now. If marking fails they stay held, so nothing removes them.
      if (!this.disposed) await hold?.commit().catch(() => undefined);
      if (this.disposed) {
        dropTurn("idle");
        // If this fails, the message is on disk as an interrupted turn.
        await this.persistSession(state).catch(() => undefined);
        throw new Error("Chat runtime is shutting down");
      }
    } catch (err) {
      if (this.activeTurns.get(sessionId) === run) dropTurn("error");
      saved();
      resolveRunDeferred();
      throw err;
    }
    saved();

    if (run.cancelled) {
      if (run.cancelReason === "daemon_restart") state.sidebarOutcome = "failed";
      state.status = "idle";
      state.activeTurnId = null;
      state.quotaWait = null;
      assistantMessage.streaming = false;
      assistantMessage.endedAt = new Date().toISOString();
      state.updatedAt = assistantMessage.endedAt;
      const rev = this.bumpRevision(state);
      await this.persistSession(state).catch(() => undefined);
      this.emit({
        type: "chat_turn_finished",
        sessionId,
        turnId,
        status: "cancelled",
        revision: rev,
      });
      this.emit({ type: "chat_session_updated", session: cloneState(state) });
      if (this.activeTurns.get(sessionId) === run) {
        this.activeTurns.delete(sessionId);
      }
      resolveRunDeferred();
      return { session: cloneState(state), turnId };
    }

    this.emit({ type: "chat_session_updated", session: cloneState(state) });

    void this.executeTurn(state, assistantMessage, run, {
      recovery: options.recovery,
      prompt: withAttachedFiles(request.prompt, files.map((f) => f.path)),
      mode,
      model,
      reasoningEffort,
      speed,
    }).finally(async () => {
      run.waitingForQuota = false;
      this.clearSessionPendingPermissions(sessionId, state!);
      state!.quotaWait = null;
      finalizeUnfinishedToolCalls([assistantMessage], {
        interrupted: run.cancelled || state!.status === "error",
      });
      if (run.cancelled && run.cancelReason === "daemon_restart") assistantMessage.interrupted = true;
      if (run.cancelled) {
        if (run.cancelReason === "daemon_restart") state!.sidebarOutcome = "failed";
        else if (run.pausedByLoopGuard) state!.sidebarOutcome = "needs_input";
      } else if (state!.status === "idle") {
        if (this.options.agentTools?.isAwaiting?.(sessionId)) state!.sidebarOutcome = "waiting";
        else if (asksForReply(assistantMessage.text)) state!.sidebarOutcome = "needs_input";
        else if (!this.options.isOnScreen?.(sessionId)) state!.sidebarOutcome = "done";
      }
      if (state!.queue?.length && (state!.status === "error" ||
          (run.cancelled && run.cancelReason !== "daemon_restart"))) state!.queuePaused = true;
      if (state!.provider === "codex") {
        if (run.anchor) recordAnchor(state!, run.anchor);
        else refreshControls(state!);
      } else if (state!.provider === "claude") {
        if (run.anchor && !run.cancelled && state!.status === "idle") {
          recordAnchor(state!, { ...run.anchor, mode: "both" });
        } else if (run.cancelled || state!.status === "error") {
          recordAnchor(state!, {
            messageId: "msg-" + run.turnId.slice(5),
            start: run.anchor?.start,
            end: run.anchor?.end,
            mode: "conversation",
          });
        } else {
          refreshControls(state!);
        }
      } else {
        refreshControls(state!);
      }
      state!.activeTurnId = null;
      state!.updatedAt = new Date().toISOString();
      this.bumpRevision(state!);
      const revision = state!.revision;
      let savedReply = false;
      try {
        await this.persistSession(state!);
        savedReply = true;
      } catch {
        // Avoid unhandled rejection if disk write fails during cleanup.
      }
      this.emit({ type: "chat_session_updated", session: cloneState(state!) });
      if (this.activeTurns.get(sessionId) === run) {
        this.activeTurns.delete(sessionId);
      }
      resolveRunDeferred();
      if (this.retryHistory.delete(state!)) void this.recoverRewindPoints(state!);
      if (savedReply && !run.cancelled && !this.disposed && state!.status === "idle" && !assistantMessage.hostError) {
        // The token is already closed. Only this turn's saved reply can trigger its archive.
        if (!options.onSavedReply && !state!.queue?.length) {
          void run.agentTools?.archiveAfterReply?.(revision)
            .catch(() => console.warn("Could not archive chat after reply"));
        }
        void options.onSavedReply?.(run.finalReply ?? assistantMessage.text, revision)
          .catch(() => console.warn("Could not complete chat transfer"));
      }
      if (!run.cancelled && state!.status === "idle" && state!.queue?.length) {
        void this.serial(sessionId, () => this.dispatchQueue(state!, false))
          .catch(() => console.warn("Chat queue paused after delivery failed"));
      }
    });

    return { session: cloneState(state), turnId };
  }

  /**
   * The save of the same message, sent before, while it is under way. A copy that could not be
   * saved never ran, so a retry has to know how the save ended.
   */
  private savingCopy(sessionId: string, clientRequestId: string | undefined): Promise<void> | undefined {
    const run = this.activeTurns.get(sessionId);
    return clientRequestId && run?.turnId === `turn-${clientRequestId}` ? run.saving : undefined;
  }

  private findSentTurn(
    state: ChatSessionState,
    clientRequestId: string | undefined,
  ): { session: ChatSessionState; turnId: string } | null {
    if (!clientRequestId) return null;
    const full = this.dormant.has(state) ? this.view(state) : state;
    const sent = full.followUpReceipts?.includes(clientRequestId) ||
      full.queue?.some(item => item.id === clientRequestId) ||
      full.messages.some((m) => m.id === `msg-${clientRequestId}`);
    return sent ? { session: cloneState(full), turnId: `turn-${clientRequestId}` } : null;
  }

  async respondPermission(
    sessionId: string,
    permissionId: string,
    decision: PermissionDecision,
    confirmedForm = false,
    localOwner = false,
  ): Promise<PermissionRequest> {
    const entry = this.pendingPermissions.get(permissionId);
    if (!entry || entry.request.sessionId !== sessionId) {
      throw new PermissionNotFoundError(permissionId);
    }
    // A run that is being waited for may still be answered; a shared project's may only be refused.
    const asking = this.sessions.get(sessionId);
    if (decision !== "deny" && asking && this.options.sharing?.shared(asking.cwd) &&
        !(localOwner && this.activeTurns.get(sessionId)?.localOwner && this.options.sharing.allowsOwnerChat?.(asking.cwd))) {
      throw new ChatSharedError();
    }
    this.pendingPermissions.delete(permissionId);

    // A legacy client can show the generic summary but not the form itself.
    if (entry.request.confirmation && (!confirmedForm || decision !== "allow_once")) decision = "deny";
    if (decision === "allow_session") {
      let allowed = this.allowedGrantsBySession.get(sessionId);
      if (!allowed) {
        allowed = new Set();
        this.allowedGrantsBySession.set(sessionId, allowed);
      }
      allowed.add(entry.scopeKey);
    }

    const resolved: PermissionRequest = {
      ...entry.request,
      status: "resolved",
      decision,
    };

    const state = this.sessions.get(sessionId);
    if (state) {
      state.pendingPermissions = state.pendingPermissions.filter((p) => p.id !== permissionId);
      if (state.pendingPermissions.length === 0 && state.status === "waiting_permission") {
        state.status = "running";
      }
      const rev = this.bumpRevision(state);
      this.emit({
        type: "chat_permission_resolved",
        sessionId,
        permissionId,
        decision,
        revision: rev,
      });
    }

    entry.resolve(decision);
    return resolved;
  }

  async stopProvider(provider: string): Promise<void> {
    const stops = [...this.sessions.values()]
      .filter(s => s.provider === provider)
      .map(s => this.cancelTurn(s.sessionId));
    await Promise.all(stops);
  }

  async cancelTurn(
    sessionId: string,
    reason: QuotaWaitCancelReason = "user_cancel",
    turnId?: string,
    requireStop = false,
  ): Promise<boolean> {
    const run = this.activeTurns.get(sessionId);
    if (turnId !== undefined && run?.turnId !== turnId) return false;
    // Counted even with no turn running: a send may still be reading its files.
    if (reason !== "new_message") {
      this.stopRequests.set(sessionId, (this.stopRequests.get(sessionId) ?? 0) + 1);
    }
    const pending = this.sessions.get(sessionId);
    if (!run && pending?.restartRecovery && reason !== "daemon_restart") {
      this.recoveryQueue.delete(pending);
      delete pending.restartRecovery;
      this.bumpRevision(pending);
      await this.persistSession(pending);
      this.emit({ type: "chat_session_updated", session: cloneState(pending) });
      return true;
    }
    if (!run) return false;
    // Preserve the first cancelReason if concurrent cancel calls arrive.
    if (!run.cancelled) {
      run.cancelled = true;
      run.cancelReason = reason;
      if (reason === "daemon_restart" && pending?.status === "running" && !pending.archivedAt) {
        pending.restartRecovery = "automatic";
      }
      // The CLI takes a moment to die, and may not call tools meanwhile.
      run.agentTools?.close();
    }
    const child = run.child;
    run.abortController.abort();

    const state = this.sessions.get(sessionId);
    if (state) {
      this.clearSessionPendingPermissions(sessionId, state);
    } else {
      for (const [permId, entry] of this.pendingPermissions.entries()) {
        if (entry.request.sessionId === sessionId) {
          this.pendingPermissions.delete(permId);
          entry.resolve("deny");
        }
      }
    }

    let stopped = true;
    let deadline: NodeJS.Timeout | undefined;
    try {
      const hook = run.cancelHook?.();
      if (requireStop && hook) {
        // Leave room for the provider's own acknowledgement timeout.
        await Promise.race([hook, new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new ChatTurnConflictError(sessionId)), REMOTE_STOP_MS + 1000);
        })]);
      } else await hook;
    } catch {
      // Still try to stop the child, but do not discard a chat on a failed stop.
      stopped = false;
    } finally {
      clearTimeout(deadline);
    }

    if (run.child || (requireStop && child)) {
      // Give the provider a brief moment to react to the protocol interrupt before SIGTERM.
      await new Promise((r) => setTimeout(r, INTERRUPT_GRACE_MS));
      const target = run.child ?? (requireStop ? child : undefined);
      if (target && !await terminateProcessGroup(target, CANCEL_GRACE_MS)) stopped = false;
    }
    if (requireStop && !stopped) throw new ChatTurnConflictError(sessionId);
    return true;
  }

  /** Ends the Antigravity quota wait of a chat at once. False when it is not waiting. */
  retryQuotaWait(sessionId: string): boolean {
    const retry = this.activeTurns.get(sessionId)?.retryQuota;
    retry?.();
    return Boolean(retry);
  }

  async waitForIdle(sessionId: string): Promise<void> {
    const run = this.activeTurns.get(sessionId);
    if (run) {
      await run.promise;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.naming.abort();
    await this.migration;
    const ids = [...this.activeTurns.keys()];
    await Promise.all(ids.map((id) => this.cancelTurn(id, "daemon_restart")));
    const pending = [...this.activeTurns.values()].map((r) => r.promise.catch(() => undefined));
    if (pending.length > 0) {
      await Promise.race([
        Promise.all(pending),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 2500);
          t.unref();
        }),
      ]);
    }
    await Promise.allSettled([...this.sessionWriteQueues.values()]);
    if (this.confirmSocketStart) {
      await this.confirmSocketStart.catch(() => undefined);
    }
    await this.confirmSocket?.close().catch(() => undefined);
    this.confirmSocket = undefined;
  }

  private ensureConfirmSocket(): Promise<ConfirmSocketServer | null> {
    if (this.disposed || !this.options.homeDir) return Promise.resolve(null);
    if (this.confirmSocket) return Promise.resolve(this.confirmSocket);
    if (!this.confirmSocketStart) {
      const server = new ConfirmSocketServer({
        homeDir: this.options.homeDir,
        requestConfirmation: (req, signal) => this.requestExternalConfirmation(req, signal),
      });
      this.confirmSocketStart = server
        .start()
        .then(() => {
          if (this.disposed) {
            void server.close().catch(() => undefined);
            return null;
          }
          this.confirmSocket = server;
          return server;
        })
        .catch((err) => {
          console.warn("Could not start local confirmation socket:", err);
          this.confirmSocketStart = undefined;
          return null;
        });
    }
    return this.confirmSocketStart;
  }

  private async requestGoogleHelperConfirmation(
    state: ChatSessionState,
    turnId: string,
    message: string,
    question: string,
    signal: AbortSignal,
  ): Promise<"allow_once" | "deny"> {
    const decision = await this.requestPermissionFromUser(
      state,
      turnId,
      "ask",
      {
        toolName: "MCP google_helper",
        summary: GOOGLE_HELPER_CONFIRM_SUMMARY,
        confirmation: { message, question },
      },
      signal,
    );
    return decision === "allow_once" ? "allow_once" : "deny";
  }

  private async requestExternalConfirmation(
    req: ExternalConfirmationRequest,
    signal: AbortSignal,
  ): Promise<"allow_once" | "deny"> {
    if (this.disposed || signal.aborted) return "deny";
    const state = this.sessions.get(req.sessionId);
    const active = this.activeTurns.get(req.sessionId);
    if (
      !state ||
      !active ||
      active.turnId !== req.turnId ||
      active.cancelled ||
      (this.options.sharing?.shared(state.cwd) &&
        !(active.localOwner && this.options.sharing.allowsOwnerChat?.(state.cwd)))
    ) {
      return "deny";
    }
    return this.requestGoogleHelperConfirmation(
      state,
      req.turnId,
      req.message,
      req.question,
      signal,
    );
  }

  private async requestPermissionFromUser(
    state: ChatSessionState,
    turnId: string,
    mode: PermissionMode,
    info: {
      toolName: string;
      category?: ChatToolKind;
      summary: string;
      command?: string;
      filePath?: string;
      cwd?: string;
      input?: string;
      rawInput?: unknown;
      confirmation?: PermissionRequest["confirmation"];
      denyInfo?: { reason?: string };
    },
    /** Aborts when the agent takes its request back. */
    withdrawn?: AbortSignal,
  ): Promise<PermissionDecision> {
    const effectiveCwd = info.cwd || state.cwd;
    const toolCategory = info.category ?? classifyToolKind(info.toolName);
    const safety = this.options.getConfig().safety;
    const reqId = `perm-${randomUUID()}`;
    const epochBefore = this.permissionEpoch.get(state.sessionId) ?? 0;

    let forcedAskByHostRule = false;
    if (!info.confirmation) {
      const hostMatch = evaluateHostPermissionRules(
        safety.permissionRules,
        {
          toolName: info.toolName,
          category: toolCategory,
          command: info.command,
          filePath: info.filePath,
          cwd: effectiveCwd,
          rawInput: info.rawInput,
        },
        { homeDir: this.options.homeDir },
      );
      if (hostMatch?.effect === "deny") {
        const label = hostMatch.ruleName ? `"${hostMatch.ruleName}"` : hostMatch.ruleId;
        const msg = `Denied by host permission rule ${label}`;
        if (info.denyInfo) info.denyInfo.reason = msg;
        const streamingReply = state.messages.findLast((m) => m.role === "assistant" && m.streaming);
        if (streamingReply) {
          this.upsertToolCall(state, streamingReply, turnId, {
            id: `perm-denied-${reqId}`,
            name: info.toolName,
            kind: toolCategory,
            status: "error",
            summary: msg,
          });
        }
        return "deny";
      }
      if (hostMatch?.effect === "allow") {
        return "allow_once";
      }
      if (hostMatch?.effect === "ask") {
        forcedAskByHostRule = true;
      }
    }

    if (!info.confirmation && !forcedAskByHostRule && (mode === "auto" || mode === "full")) {
      return "allow_once";
    }
    if (
      !info.confirmation &&
      !forcedAskByHostRule &&
      mode === "edits" &&
      toolCategory === "edit" &&
      this.shouldForceHostPermissionCallback()
    ) {
      return "allow_once";
    }
    const scopeKey = buildPermissionScopeKey({
      toolName: info.toolName,
      command: info.command,
      filePath: info.filePath,
      cwd: effectiveCwd,
      summary: info.summary,
      rawInput: info.rawInput,
    });
    const allowed = this.allowedGrantsBySession.get(state.sessionId);
    if (!info.confirmation && !forcedAskByHostRule && allowed?.has(scopeKey)) {
      return "allow_once";
    }

    let pluginNotes: Array<{ pluginId: string; pluginName: string; note: string }> | undefined;
    if (this.options.pluginHooks) {
      const intercepted = await this.options.pluginHooks.beforePermissionPrompt({
        agent: {
          id: state.sessionId,
          workspaceId: state.workspaceId,
          directory: effectiveCwd,
          provider: state.provider,
          title: state.title,
          mode,
        },
        permission: {
          id: reqId,
          tool: info.toolName,
          summary: info.summary || `Approve ${info.toolName}`,
          command: info.command ?? null,
          input: info.input ?? null,
        },
      });
      if (
        withdrawn?.aborted ||
        this.disposed ||
        this.sessions.get(state.sessionId) !== state ||
        (this.permissionEpoch.get(state.sessionId) ?? 0) !== epochBefore
      ) {
        return "deny";
      }
      const activeRun = this.activeTurns.get(state.sessionId);
      if (!activeRun || activeRun.turnId !== turnId || activeRun.cancelled) return "deny";
      if (!info.confirmation && !forcedAskByHostRule && this.allowedGrantsBySession.get(state.sessionId)?.has(scopeKey)) {
        return "allow_once";
      }
      if (intercepted.denied) {
        const by = intercepted.deniedBy ? `plugin "${intercepted.deniedBy}"` : "plugin";
        const msg = intercepted.reason ? `Denied by ${by}: ${intercepted.reason}` : `Denied by ${by}`;
        if (info.denyInfo) info.denyInfo.reason = msg;
        const streamingReply = state.messages.findLast((m) => m.role === "assistant" && m.streaming);
        if (streamingReply) {
          this.upsertToolCall(state, streamingReply, turnId, {
            id: `perm-denied-${reqId}`,
            name: info.toolName,
            status: "error",
            summary: msg,
          });
        }
        return "deny";
      }
      if (intercepted.notes.length > 0) {
        pluginNotes = intercepted.notes;
      }
    }

    const activeRunForReview = this.activeTurns.get(state.sessionId);
    if (
      !info.confirmation &&
      !forcedAskByHostRule &&
      activeRunForReview?.turnId === turnId &&
      !activeRunForReview.cancelled &&
      this.isAutoReviewActive(state, activeRunForReview)
    ) {
      const reviewAbort = new AbortController();
      const abortReview = () => reviewAbort.abort();
      withdrawn?.addEventListener("abort", abortReview, { once: true });
      activeRunForReview.abortController.signal.addEventListener("abort", abortReview, { once: true });
      try {
        const reviewResult = await reviewPermissionRequest({
          config: safety.autoReview,
          sessionProvider: state.provider,
          request: {
            toolName: info.toolName,
            category: toolCategory,
            summary: info.summary,
            command: info.command,
            filePath: info.filePath,
            cwd: effectiveCwd,
            rawInput: info.rawInput,
          },
          invoke: (params) => this.invokeAutoReviewer(params),
          signal: reviewAbort.signal,
        });
        if (
          withdrawn?.aborted ||
          this.disposed ||
          this.sessions.get(state.sessionId) !== state ||
          (this.permissionEpoch.get(state.sessionId) ?? 0) !== epochBefore
        ) {
          return "deny";
        }
        const postRun = this.activeTurns.get(state.sessionId);
        if (!postRun || postRun.turnId !== turnId || postRun.cancelled) return "deny";
        if (reviewResult.decision === "allow") {
          // Auto-review approvals are strictly one-shot and never persisted as session grants.
          return "allow_once";
        }
      } finally {
        withdrawn?.removeEventListener("abort", abortReview);
        activeRunForReview.abortController.signal.removeEventListener("abort", abortReview);
      }
    }

    const req: PermissionRequest = {
      id: reqId,
      sessionId: state.sessionId,
      turnId,
      confirmation: info.confirmation,
      toolName: info.toolName,
      summary: info.summary || `Approve ${info.toolName}`,
      command: info.command,
      input: info.input,
      cwd: effectiveCwd,
      createdAt: new Date().toISOString(),
      status: "pending",
      ...(pluginNotes ? { pluginNotes } : {}),
    };

    state.status = "waiting_permission";
    state.pendingPermissions.push(req);
    const rev = this.bumpRevision(state);
    // The permission events say all that changed. The whole chat would take a phone seconds.
    this.emit({ type: "chat_permission_requested", permission: { ...req }, revision: rev });

    return new Promise<PermissionDecision>((resolve) => {
      this.pendingPermissions.set(req.id, { request: req, scopeKey, resolve });
      withdrawn?.addEventListener("abort", () => {
        void this.respondPermission(state.sessionId, req.id, "deny").catch(() => undefined);
      }, { once: true });
    });
  }

  /** A steer received mid-sentence belongs after the entire provider text block. */
  private closeTextBlock(state: ChatSessionState, reply: ChatMessage, run: ActiveTurnRun): void {
    if (!run.streamingBlock) return;
    run.streamingBlock = false;
    let changed = false;
    for (let i = state.messages.lastIndexOf(reply) - 1; i >= 0; i--) {
      const message = state.messages[i]!;
      const cut = message.steerAt;
      if (!cut?.openBlock || cut.replyId !== reply.id) break;
      message.steerAt = { ...cut, text: reply.text.length, openBlock: false };
      changed = true;
    }
    if (changed) {
      this.bumpRevision(state);
      this.emit({ type: "chat_session_updated", session: cloneState(state) });
    }
  }

  private appendDelta(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    turnId: string,
    delta: string,
  ): void {
    if (!delta) return;
    assistantMessage.text += delta;
    const rev = this.bumpRevision(state);
    this.emit({
      type: "chat_turn_delta",
      sessionId: state.sessionId,
      turnId,
      messageId: assistantMessage.id,
      delta,
      revision: rev,
    });
  }

  private upsertToolCall(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    turnId: string,
    toolCall: Partial<ChatToolCall> & { id: string },
  ): void {
    const idx = assistantMessage.toolCalls.findIndex((t) => t.id === toolCall.id);
    if (idx === -1) {
      const name = toolCall.name ?? "Tool";
      assistantMessage.toolCalls.push({
        textOffset: assistantMessage.text.length,
        id: toolCall.id,
        name,
        kind: toolCall.kind ?? classifyToolKind(name),
        status: toolCall.status ?? "running",
        summary: toolCall.summary ?? "",
        input: toolCall.input,
        output: toolCall.output,
        ...(toolCall.mcpServer ? { mcpServer: toolCall.mcpServer } : {}),
        ...(toolCall.mcpTool ? { mcpTool: toolCall.mcpTool } : {}),
      });
    } else {
      const existing = assistantMessage.toolCalls[idx]!;
      const nextName = toolCall.name ?? existing.name;
      assistantMessage.toolCalls[idx] = {
        ...existing,
        ...(toolCall.name !== undefined ? { name: toolCall.name } : {}),
        kind: toolCall.kind ?? existing.kind ?? classifyToolKind(nextName),
        ...(toolCall.status !== undefined ? { status: toolCall.status } : {}),
        ...(toolCall.summary !== undefined ? { summary: toolCall.summary } : {}),
        ...(toolCall.input !== undefined ? { input: toolCall.input } : {}),
        ...(toolCall.output !== undefined ? { output: toolCall.output } : {}),
        ...(toolCall.mcpServer !== undefined ? { mcpServer: toolCall.mcpServer } : {}),
        ...(toolCall.mcpTool !== undefined ? { mcpTool: toolCall.mcpTool } : {}),
      };
    }
    const run = this.activeTurns.get(state.sessionId);
    if (run?.turnId === turnId) {
      run.activity.observe(assistantMessage.toolCalls[idx === -1 ? assistantMessage.toolCalls.length - 1 : idx]!);
    }
    const current = assistantMessage.toolCalls[idx === -1 ? assistantMessage.toolCalls.length - 1 : idx]!;
    const rev = this.bumpRevision(state);
    this.emit({
      type: "chat_tool_call",
      sessionId: state.sessionId,
      turnId,
      messageId: assistantMessage.id,
      toolCall: { ...current },
      revision: rev,
    });
    if (
      run?.turnId === turnId &&
      !run.cancelled &&
      !state.loopPause &&
      !current.id.startsWith("perm-denied-")
    ) {
      const pause = this.getLoopGuard(state.sessionId).observe(
        current,
        this.options.getConfig().safety.loopGuard,
      );
      if (pause) {
        const persistedPause: LoopPauseState = {
          ...pause,
          ...(run.autoReview ? { autoReview: true } : {}),
        };
        run.pausedByLoopGuard = true;
        state.loopPause = persistedPause;
        state.sidebarOutcome = "needs_input";
        const pauseRev = this.bumpRevision(state);
        void this.persistSession(state).catch(() => undefined);
        this.emit({
          type: "chat_loop_paused",
          sessionId: state.sessionId,
          pause: { ...persistedPause },
          revision: pauseRev,
        });
        this.emit({ type: "chat_session_updated", session: cloneState(state) });
        void this.cancelTurn(state.sessionId, "user_cancel", turnId).catch(() => undefined);
      }
    }
    if (this.options.pluginHooks?.hasToolDisplayHooks()) {
      const snapshot = { ...current };
      const statusAtCall = snapshot.status;
      void this.options.pluginHooks
        .beforeToolDisplay({
          agent: {
            id: state.sessionId,
            workspaceId: state.workspaceId,
            directory: state.cwd,
            provider: state.provider,
            title: state.title,
            mode: state.mode,
          },
          toolCall: {
            id: snapshot.id,
            name: snapshot.name,
            kind: snapshot.kind,
            status: snapshot.status,
            summary: snapshot.summary,
          },
        })
        .then((transformed) => {
          if (this.disposed || this.sessions.get(state.sessionId) !== state) return;
          const active = this.activeTurns.get(state.sessionId);
          if (!active || active.turnId !== turnId) return;
          const targetIdx = assistantMessage.toolCalls.findIndex((t) => t.id === snapshot.id);
          if (targetIdx === -1) return;
          const live = assistantMessage.toolCalls[targetIdx]!;
          // Avoid overwriting a newer tool call update with a stale hook result.
          if (
            live.status !== statusAtCall ||
            live.summary !== snapshot.summary ||
            live.output !== snapshot.output
          ) {
            return;
          }
          const nextDisplay = transformed.pluginDisplay;
          if (JSON.stringify(nextDisplay ?? null) === JSON.stringify(live.pluginDisplay ?? null)) return;
          const { pluginDisplay: _staleDisplay, ...restLive } = live;
          assistantMessage.toolCalls[targetIdx] = nextDisplay
            ? { ...restLive, pluginDisplay: nextDisplay }
            : restLive;
          const nextRev = this.bumpRevision(state);
          this.emit({
            type: "chat_tool_call",
            sessionId: state.sessionId,
            turnId,
            messageId: assistantMessage.id,
            toolCall: { ...assistantMessage.toolCalls[targetIdx]! },
            revision: nextRev,
          });
        })
        .catch(() => undefined);
    }
  }

  private upsertThought(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    turnId: string,
    thought: { id: string; delta?: string; text?: string; done?: boolean },
  ): void {
    const list = (assistantMessage.thoughts ??= []);
    const idx = list.findIndex((t) => t.id === thought.id);
    const nowIso = new Date().toISOString();
    if (idx === -1) {
      const initial = (thought.text ?? thought.delta ?? "").slice(0, MAX_THOUGHT_CHARS);
      if (!initial.trim()) return;
      list.push({
        textOffset: assistantMessage.text.length,
        id: thought.id,
        text: initial,
        ...(thought.done ? { done: true } : { startedAt: nowIso }),
      });
    } else {
      const existing = list[idx]!;
      let nextText = existing.text;
      if (thought.text !== undefined) {
        nextText = thought.text.slice(0, MAX_THOUGHT_CHARS);
      } else if (thought.delta) {
        nextText = (existing.text + thought.delta).slice(0, MAX_THOUGHT_CHARS);
      }
      list[idx] = {
        ...existing,
        text: nextText,
        ...(thought.done !== undefined ? { done: thought.done } : {}),
        ...(thought.done && existing.startedAt && !existing.endedAt ? { endedAt: nowIso } : {}),
      };
    }
    const current = list[idx === -1 ? list.length - 1 : idx]!;
    const rev = this.bumpRevision(state);
    this.emit({
      type: "chat_thought",
      sessionId: state.sessionId,
      turnId,
      messageId: assistantMessage.id,
      thought: { ...current },
      revision: rev,
    });
  }

  private updatePlan(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    turnId: string,
    entries: ChatPlanEntry[],
  ): void {
    const textOffset = assistantMessage.plan?.textOffset ?? assistantMessage.text.length;
    assistantMessage.plan = { textOffset, entries };
    // Auto-sync agent plan/todo steps into the persistent session goal state so progress survives
    // turn boundaries, app reloads, and provider switches without manual user maintenance.
    if (entries.length > 0) {
      const prev = state.sessionGoal;
      const agentRevisedPlan = prev?.reviewStatus === "revision_requested";
      state.sessionGoal = {
        ...(prev?.goal ? { goal: prev.goal } : {}),
        ...(prev?.planDocument ? { planDocument: prev.planDocument } : {}),
        steps: entries.map((e) => ({ ...e })),
        reviewStatus: agentRevisedPlan ? "pending" : (prev?.reviewStatus ?? "pending"),
        ...(agentRevisedPlan ? {} : prev?.reviewNote ? { reviewNote: prev.reviewNote } : {}),
        updatedBy: "agent",
        updatedAt: new Date().toISOString(),
      };
    }
    const rev = this.bumpRevision(state);
    this.emit({
      type: "chat_plan",
      sessionId: state.sessionId,
      turnId,
      messageId: assistantMessage.id,
      plan: { textOffset, entries: entries.map((e) => ({ ...e })) },
      revision: rev,
    });
  }

  private finalizeAttemptOrphans(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    turnId: string,
    cancelled = false,
  ): void {
    const reason = cancelled ? "Turn stopped by user" : "Interrupted";
    for (const tc of assistantMessage.toolCalls) {
      if (tc.status === "running" || tc.status === "pending") {
        this.upsertToolCall(state, assistantMessage, turnId, {
          id: tc.id,
          status: "error",
          output: tc.output || reason,
        });
      }
    }
    for (const th of assistantMessage.thoughts ?? []) {
      if (!th.done) {
        this.upsertThought(state, assistantMessage, turnId, {
          id: th.id,
          done: true,
        });
      }
    }
  }

  private persistNativeId(state: ChatSessionState, nativeId: string, accountId?: string): void {
    const trimmed = nativeId.trim();
    if (!isValidNativeSessionId(trimmed)) {
      return;
    }
    const nextAccountId = accountId ?? state.nativeAccountId ?? null;
    if (state.nativeId === trimmed && state.nativeAccountId === nextAccountId) {
      return;
    }
    state.nativeId = trimmed;
    if (accountId !== undefined) {
      state.nativeAccountId = accountId;
    }
    this.bumpRevision(state);
    void this.persistSession(state).catch(() => undefined);
  }

  private launchDirectory(state: ChatSessionState): string {
    if (isPrivateWorkspace(state)) verifyPrivateFolder(state, this.sessions, this.retained);
    if (!state.cwd) throw new Error("Missing chat directory");
    return state.cwd;
  }

  private effectiveSandboxMode(state: ChatSessionState): SandboxMode {
    if (state.sandboxMode === "off" || state.sandboxMode === "workspace-write") {
      return state.sandboxMode;
    }
    if (isPrivateWorkspace(state)) return "off";
    const ws = this.options.resolveWorkspace(state.workspaceId);
    if (!ws) {
      throw new SandboxInitError(
        `Cannot determine OS write sandbox policy: workspace '${state.workspaceId}' is missing. Execution aborted to fail closed.`,
      );
    }
    return resolveSandboxMode(state.sandboxMode, ws.sandboxMode);
  }

  private spawnProviderProcess(
    state: ChatSessionState,
    binaryPath: string,
    args: readonly string[],
    env: Record<string, string | undefined>,
    overrides?: { sandboxMode?: SandboxMode; readOnly?: boolean; allowedUnixSocketPaths?: readonly string[] },
  ): ChildProcessWithoutNullStreams {
    const cwd = this.launchDirectory(state);
    const sandboxMode = overrides?.sandboxMode ?? this.effectiveSandboxMode(state);
    const prepared = prepareSandboxedSpawn({
      sandboxMode,
      workspaceDir: cwd,
      command: binaryPath,
      args,
      env,
      blockedLocalPorts: this.options.getBlockedLocalPorts?.(),
      allowedUnixSocketPaths: overrides?.allowedUnixSocketPaths,
      readOnly: overrides?.readOnly,
      ...this.options.sandboxOptions,
    });
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(prepared.command, prepared.args, {
        cwd,
        env: prepared.env,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      prepared.cleanup();
      throw error;
    }
    child.once("close", prepared.cleanup);
    child.once("error", prepared.cleanup);
    return child;
  }

  private async executeTurn(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    run: ActiveTurnRun,
    input: TurnInput,
  ): Promise<void> {
    const provider = state.provider;
    if (isBuiltinProvider(provider)) {
      run.agentTools = this.options.agentTools?.open({
        callerSessionId: state.sessionId,
        provider,
        mode: input.mode,
      });
    }
    try {
      const rewoundToHandoff = !state.nativeId && journal(state)?.provider === "codex" &&
        this.priorTurnMessages(state, assistantMessage).some(m => m.role === "user");
      if (state.pendingProviderHandoff || rewoundToHandoff || (input.recovery && !state.nativeId)) {
        const handoffPrefix = state.sideChat
          ? `This is a side chat about a selected passage from the main conversation. Earlier messages are context up to when this side chat opened; later messages in either chat do not enter the other. Earlier actions and approvals are history only. File changes share the same folder as the main chat.\nSelected passage:\n${state.sideChat.quote.split("\n").map((line) => `> ${line}`).join("\n")}\n\n`
          : state.forkedFrom
            ? "This is an independent fork. Work in the current folder. Earlier actions and approvals are history only. Do not modify the source folder.\n"
            : "";
        input = {
          ...input,
          request: input.prompt,
          prompt: handoffPrefix + buildProviderHandoff({
            priorMessages: this.priorTurnMessages(state, assistantMessage),
            currentUserPrompt: input.prompt,
            sessionGoal: state.sessionGoal,
            agentSecrets: this.options.providerRegistry?.customSecrets(),
            secretValues: this.allSecrets(),
          }),
        };
      }
      run.input = input;
      if (!isBuiltinProvider(provider)) {
        this.requireProvider(provider, input.mode, state);
        const handle = this.options.providerRegistry?.turnHandler(provider);
        if (handle) {
          if (this.effectiveSandboxMode(state) === "workspace-write") {
            throw new SandboxInitError(
              "OS write sandboxing (Workspace-Write) is not supported for plugin providers yet. Set OS sandbox to Off for this chat to run this plugin provider.",
            );
          }
          await handle({
            sessionId: state.sessionId,
            directory: this.launchDirectory(state),
            prompt: input.prompt,
            model: input.model,
          }, {
            signal: run.abortController.signal,
            write: text => this.appendDelta(state, assistantMessage, run.turnId, text),
            requestPermission: async (toolName, rawInput) => {
              const info = summarizeInput(rawInput, { allowProse: false });
              const decision = await this.requestPermissionFromUser(state, run.turnId, input.mode, {
                toolName, summary: info.summary || toolName, input: info.formatted, rawInput,
                command: info.command, filePath: info.filePath, cwd: info.cwd,
              });
              return decision === "allow_once" || decision === "allow_session";
            },
          });
        } else {
          await this.runAcpTurn(provider, state, assistantMessage, run, input);
        }
      } else if (this.turnRouter && this.accountManager &&
          this.accountManager.getState().providers[provider].accounts.length > 0) {
        await this.executeRoutedTurn(provider, state, assistantMessage, run, input);
      } else {
        switch (provider) {
          case "claude":
            await this.runClaudeTurn(state, assistantMessage, run, input);
            break;
          case "codex":
            await this.runCodexTurn(state, assistantMessage, run, input);
            break;
          case "gemini":
            await this.runAcpTurn("gemini", state, assistantMessage, run, input);
            break;
          case "antigravity":
            if (this.accountManager?.getState().unlinkedDefaultProviders.includes("antigravity") ||
                (state.nativeAccountId && state.nativeAccountId !== "default-antigravity")) {
              throw new Error("Connect an Antigravity account in Settings to continue.");
            }
            await this.executeAntigravityTurn(state, assistantMessage, run, input);
            break;
        }
      }

      // Capture the checkout before publishing turn completion to clients.
      if (!run.cancelled && state.cwd && existsSync(join(state.cwd, ".git"))) {
        assistantMessage.forkCommit = await headAt(state.cwd);
      }
      if (run.cancelled) {
        if (
          run.cancelReason === "user_cancel" &&
          !assistantMessage.text.includes("[Turn stopped by user]")
        ) {
          const sep = assistantMessage.text.trim() ? "\n\n" : "";
          this.appendDelta(state, assistantMessage, run.turnId, `${sep}[Turn stopped by user]`);
        }
        finalizeUnfinishedToolCalls([assistantMessage], { interrupted: true });
        state.status = "idle";
        state.quotaWait = null;
        const rev = this.bumpRevision(state);
        this.emit({
          type: "chat_turn_finished",
          sessionId: state.sessionId,
          turnId: run.turnId,
          status: "cancelled",
          revision: rev,
        });
      } else {
        if (run.compact) {
          if (state.contextUsage?.id === run.previousReading) this.recordUsage(state, run, undefined);
          if (!assistantMessage.text.trim()) {
            this.appendDelta(state, assistantMessage, run.turnId,
              run.compacted ? "Context compacted." : "Compaction request finished.");
          }
        }
        finalizeUnfinishedToolCalls([assistantMessage], { interrupted: false });
        delete state.pendingDirectoryChange;
        delete state.pendingProviderHandoff;
        state.status = "idle";
        state.quotaWait = null;
        const rev = this.bumpRevision(state);
        this.emit({
          type: "chat_turn_finished",
          sessionId: state.sessionId,
          turnId: run.turnId,
          status: "completed",
          revision: rev,
        });
      }
    } catch (err) {
      const message = turnErrorMessage(err);
      if (run.cancelled) {
        if (
          run.cancelReason === "user_cancel" &&
          !assistantMessage.text.includes("[Turn stopped by user]")
        ) {
          const sep = assistantMessage.text.trim() ? "\n\n" : "";
          this.appendDelta(state, assistantMessage, run.turnId, `${sep}[Turn stopped by user]`);
        }
        finalizeUnfinishedToolCalls([assistantMessage], { interrupted: true });
        state.status = "idle";
        state.quotaWait = null;
        const rev = this.bumpRevision(state);
        this.emit({
          type: "chat_turn_finished",
          sessionId: state.sessionId,
          turnId: run.turnId,
          status: "cancelled",
          revision: rev,
        });
        return;
      }
      const safeMessage = this.sanitizeErrorText(state.provider, message);
      if (err instanceof ModelNotOnAccountError) state.errorAccountLabel = err.accountLabel;
      const cause = err instanceof Error ? (err.cause ?? err) : err;
      console.error("Chat turn failed:", this.sanitizeErrorText(state.provider, String(cause)));
      finalizeUnfinishedToolCalls([assistantMessage], { interrupted: true });
      state.status = "error";
      state.quotaWait = null;
      state.error = safeMessage;
      if (!assistantMessage.text.trim()) {
        assistantMessage.text = `Error: ${safeMessage}`;
        assistantMessage.hostError = true;
      }
      const rev = this.bumpRevision(state);
      this.emit({
        type: "chat_turn_finished",
        sessionId: state.sessionId,
        turnId: run.turnId,
        status: "error",
        error: safeMessage,
        revision: rev,
      });
    } finally {
      run.agentTools?.close();
    }
  }

  private priorTurnMessages(state: ChatSessionState, assistantMessage: ChatMessage) {
    // Count from this turn's own message: a plugin's note may have landed after it.
    return withAttachmentPaths(
      state.messages.slice(0, Math.max(0, state.messages.indexOf(assistantMessage) - 1)),
      this.attachments.sessionDir(state.sessionId),
    );
  }

  private async executeRoutedTurn(
    provider: ProviderId,
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    run: ActiveTurnRun,
    input: TurnInput,
  ): Promise<void> {
    const accountManager = this.accountManager!;
    const turnRouter = this.turnRouter!;
    // Snapshot prior messages BEFORE the current turn's user+assistant messages.
    const priorMessagesSnapshot = this.priorTurnMessages(state, assistantMessage);

    const workspace = this.options.resolveWorkspace(state.workspaceId);
    const git = workspace?.git ?? describeGit(workspace?.cwd ?? state.cwd);
    const workspaceKey = accountOrderScopeId({
      id: state.workspaceId,
      git,
      worktree: workspace?.worktree,
    });

    await turnRouter.executeTurn({
      provider,
      workspaceKey,
      cancelSignal: run.abortController.signal,
      getCancelReason: () => run.cancelReason,
      onAccountSelected: (account) => {
        state.activeAccountId = account.id;
        state.status = "running";
        state.quotaWait = null;
        this.bumpRevision(state);
        this.emit({ type: "chat_session_updated", session: cloneState(state) });
      },
      onAccountSwitch: (ev) => {
        const notice: AccountSwitchedNotice = {
          id: `switch-${randomUUID()}`,
          turnId: run.turnId,
          provider,
          fromAccountId: ev.fromAccount.id,
          fromAccountLabel: ev.fromAccount.label,
          toAccountId: ev.toAccount.id,
          toAccountLabel: ev.toAccount.label,
          reason: ev.reason,
          continuityMode: ev.continuityMode,
          timestamp: ev.timestamp,
        };
        state.accountSwitches = [...(state.accountSwitches ?? []), notice];
        const rev = this.bumpRevision(state);
        void this.persistSession(state).catch(() => undefined);
        this.emit({
          type: "account_switched",
          sessionId: state.sessionId,
          turnId: run.turnId,
          provider,
          fromAccountId: ev.fromAccount.id,
          fromAccountLabel: ev.fromAccount.label,
          toAccountId: ev.toAccount.id,
          toAccountLabel: ev.toAccount.label,
          reason: ev.reason,
          continuityMode: ev.continuityMode,
          timestamp: ev.timestamp,
          revision: rev,
        });
        this.emit({ type: "chat_session_updated", session: cloneState(state) });
      },
      ...this.quotaWaitHandlers(state, run, provider),
      runAttempt: async ({
        account,
        previousAccount,
        switchReason,
        resumedFromWait,
        onContinuitySelected,
      }) => {
        const accountOverride = await accountManager.prepareLaunchOverride(provider, account.id);
        // A chat that picked no model still keeps the one its Codex thread started with.
        const settings = input.model
          ? input
          : {
              ...input,
              model: run.threadSettings?.model,
              reasoningEffort: input.reasoningEffort ?? run.threadSettings?.reasoningEffort,
            };
        const selectedModel = provider === "antigravity"
          ? agyModelId(settings.model, settings.reasoningEffort)
          : settings.model;
        await this.requireModelOnAccount(provider, selectedModel, account, accountOverride);
        if (run.cancelled) return;
        const { binaryPath, prefixArgs } = await this.resolveBinaryForProvider(
          provider,
          accountOverride,
        );
        const secretValues = this.getSecretsForProvider(provider);

        const isMidTurnFailover = previousAccount !== null && previousAccount.id !== account.id;
        // Derive session ownership strictly from state.nativeAccountId (or previousAccount only if no native session yet)
        // so post-wait recovery back to Account A never treats A as a cross-account switch from B.
        const ownerAccountId = state.nativeAccountId ?? (isMidTurnFailover ? previousAccount.id : null);
        const isImportedSessionOnIsolated =
          ownerAccountId === null && Boolean(state.nativeId) && account.kind === "isolated";
        const isCrossAccountSwitch =
          isImportedSessionOnIsolated ||
          (ownerAccountId !== null && ownerAccountId !== account.id) ||
          (isMidTurnFailover && state.nativeAccountId === null);

        if (run.compact && isCrossAccountSwitch) throw new Error("Compact this chat on its original account.");
        const handoffReason = switchReason ?? "priority_recovery";
        const startsOver = Boolean(state.pendingProviderHandoff);
        const buildHandoffPrompt = (): string => {
          // The prompt already has the conversation in it, with what its tools returned.
          if (startsOver && !assistantMessage.text.trim() && assistantMessage.toolCalls.length === 0) {
            return input.prompt;
          }
          return buildStructuredContextHandoff({
            priorMessages: startsOver ? [] : priorMessagesSnapshot,
            currentUserPrompt: startsOver ? input.prompt : (input.request ?? input.prompt),
            partialAssistantText: assistantMessage.text,
            currentTurnToolCalls: assistantMessage.toolCalls,
            reason: handoffReason,
            agentSecrets: this.options.providerRegistry?.customSecrets(),
            secretValues: this.allSecrets(),
          });
        };

        const ctx = {
          state,
          assistantMessage,
          run,
          input: { ...settings, model: selectedModel },
          account,
          accountOverride,
          binaryPath,
          prefixArgs,
          secretValues,
          ownerAccountId,
          isMidTurnFailover,
          isCrossAccountSwitch,
          resumedFromWait,
          buildHandoffPrompt,
          onContinuitySelected,
        };

        try {
          if (provider === "claude") {
            return await this.executeClaudeRoutedAttempt(ctx);
          }
          if (provider === "codex") {
            return await this.executeCodexRoutedAttempt(ctx);
          }
          return await this.executeAcpRoutedAttempt(provider, ctx);
        } catch (err) {
          this.finalizeAttemptOrphans(state, assistantMessage, run.turnId, run.cancelled);
          throw err;
        } finally {
          // Always clear any orphaned pending permissions from a failed/interrupted attempt.
          this.clearSessionPendingPermissions(state.sessionId, state);
        }
      },
    });
  }

  /** What a chat shows while a turn waits for a quota to reset. */
  private quotaWaitHandlers(
    state: ChatSessionState,
    run: ActiveTurnRun,
    provider: ProviderId,
  ) {
    return {
      onQuotaWaitStarted: (ev: {
        waitToken: string;
        targetAccount: { id: string; label: string };
        resumeAt: string;
        startedAt: string;
      }) => {
        run.waitingForQuota = true;
        state.status = "waiting_for_quota";
        state.quotaWait = {
          waitToken: ev.waitToken,
          turnId: run.turnId,
          provider,
          targetAccountId: ev.targetAccount.id,
          targetAccountLabel: ev.targetAccount.label,
          resumeAt: ev.resumeAt,
          startedAt: ev.startedAt,
        };
        const rev = this.bumpRevision(state);
        void this.persistSession(state).catch(() => undefined);
        this.emit({
          type: "quota_wait_started",
          sessionId: state.sessionId,
          turnId: run.turnId,
          provider,
          targetAccountId: ev.targetAccount.id,
          targetAccountLabel: ev.targetAccount.label,
          resumeAt: ev.resumeAt,
          waitToken: ev.waitToken,
          revision: rev,
        });
        this.emit({ type: "chat_session_updated", session: cloneState(state) });
      },
      onQuotaWaitCancelled: (ev: { waitToken: string; reason: QuotaWaitCancelReason }) => {
        run.waitingForQuota = false;
        state.quotaWait = null;
        if (state.status === "waiting_for_quota") {
          state.status = run.cancelled ? "idle" : "running";
        }
        const rev = this.bumpRevision(state);
        void this.persistSession(state).catch(() => undefined);
        this.emit({
          type: "quota_wait_cancelled",
          sessionId: state.sessionId,
          turnId: run.turnId,
          waitToken: ev.waitToken,
          reason: ev.reason,
          revision: rev,
        });
      },
      onQuotaWaitResumed: (ev: { waitToken: string; account: { id: string; label: string } }) => {
        run.waitingForQuota = false;
        state.quotaWait = null;
        state.status = "running";
        if (this.accountManager?.getAccount(provider, ev.account.id)) state.activeAccountId = ev.account.id;
        const rev = this.bumpRevision(state);
        void this.persistSession(state).catch(() => undefined);
        this.emit({
          type: "quota_wait_resumed",
          sessionId: state.sessionId,
          turnId: run.turnId,
          waitToken: ev.waitToken,
          accountId: ev.account.id,
          accountLabel: ev.account.label,
          revision: rev,
        });
        this.emit({ type: "chat_session_updated", session: cloneState(state) });
      },
    };
  }

  private executeAntigravityTurn(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    run: ActiveTurnRun,
    input: TurnInput,
  ): Promise<void> {
    const model = agyModelId(input.model, input.reasoningEffort);
    return runAntigravityTurn({
      waitEnabled: this.accountManager?.getState().providers.antigravity.policy.waitOnAllExhaustedEnabled,
      model,
      signal: run.abortController.signal,
      cancelReason: () => run.cancelReason,
      setRetry: (retry) => {
        run.retryQuota = retry ?? undefined;
      },
      attempt: async (isRetry) => {
        const madeProgress =
          assistantMessage.text.trim().length > 0 || assistantMessage.toolCalls.length > 0;
        try {
          return await this.runAcpTurn(
            "antigravity",
            state,
            assistantMessage,
            run,
            { ...input, model },
            {
              quotaGate: new AgyQuotaGate(),
              ...(isRetry && madeProgress
                ? {
                    promptOverride: `Continue fulfilling the previous user request seamlessly.\n\nOriginal request:\n${input.request ?? input.prompt}`,
                  }
                : {}),
            },
          );
        } catch (err) {
          this.finalizeAttemptOrphans(state, assistantMessage, run.turnId, run.cancelled);
          throw err;
        }
      },
      ...this.quotaWaitHandlers(state, run, "antigravity"),
    });
  }

  private async executeClaudeRoutedAttempt(ctx: {
    state: ChatSessionState;
    assistantMessage: ChatMessage;
    run: ActiveTurnRun;
    input: TurnInput;
    account: { id: string; kind: string };
    accountOverride: ProviderAccountLaunchOverride;
    binaryPath: string;
    prefixArgs: string[];
    secretValues: readonly string[];
    ownerAccountId: string | null;
    isMidTurnFailover: boolean;
    isCrossAccountSwitch: boolean;
    resumedFromWait: boolean;
    buildHandoffPrompt: () => string;
    onContinuitySelected: (mode: ContinuityMode) => void;
  }): Promise<{ continuityModeUsed: ContinuityMode }> {
    const {
      state,
      assistantMessage,
      run,
      input,
      account,
      accountOverride,
      binaryPath,
      prefixArgs,
      secretValues,
      ownerAccountId,
      isMidTurnFailover,
      isCrossAccountSwitch,
      resumedFromWait,
      buildHandoffPrompt,
      onContinuitySelected,
    } = ctx;

    const hasPartialProgress =
      assistantMessage.text.trim().length > 0 || assistantMessage.toolCalls.length > 0;
    // Redact prompt text when crossing account boundaries so credentials in user prompts
    // never leak to a lower-priority account via native_resume continuationPrompt.
    const forAccount = (prompt: string): string =>
      isCrossAccountSwitch ? redactOnboardingText(prompt, secretValues) : prompt;
    const continuationPrompt =
      (isMidTurnFailover || resumedFromWait) && hasPartialProgress
        ? `Continue fulfilling the previous user request seamlessly from where the interrupted turn left off.\n\nOriginal request:\n${forAccount(input.request ?? input.prompt)}`
        : forAccount(input.prompt);

    if (!isCrossAccountSwitch) {
      await this.runClaudeTurn(state, assistantMessage, run, input, {
        accountOverride,
        accountId: account.id,
        promptOverride: continuationPrompt,
      });
      return { continuityModeUsed: "native_resume" };
    }

    const accountManager = this.accountManager!;
    const sourceConfigDir = ownerAccountId
      ? accountManager.getAccountConfigDir("claude", ownerAccountId)
      : accountManager.getProviderDefaultDir("claude");
    const targetConfigDir = accountManager.getAccountConfigDir("claude", account.id);
    const sameConfigDir =
      sourceConfigDir !== null &&
      targetConfigDir !== null &&
      resolve(sourceConfigDir) === resolve(targetConfigDir);

    const sourceJsonl =
      !sameConfigDir &&
      sourceConfigDir &&
      state.nativeId &&
      !isClaudeBinaryMarkedUnsafeForForkResume(binaryPath, prefixArgs)
        ? await findClaudeSessionJsonl(sourceConfigDir, state.cwd, state.nativeId)
        : null;

    if (sourceJsonl) {
      // Stage source JSONL into an isolated private temp directory with secret redaction so even
      // a buggy CLI can NEVER mutate Account #1's live config dir or leak Account #1 secrets.
      const { stageDir, stagedJsonlPath } = await stageClaudeForkSourceJsonl(
        this.options.homeDir,
        sourceJsonl,
        secretValues,
      );
      const beforeSnap = await snapshotDirectoryState(stageDir);
      const textLenBefore = assistantMessage.text.length;
      const toolCountBefore = assistantMessage.toolCalls.length;
      let nativeInitVerified = false;
      let nativeEmitted = false;
      const emitNativeOnce = () => {
        if (!nativeEmitted && !run.cancelled) {
          nativeEmitted = true;
          onContinuitySelected("native_resume");
        }
      };

      try {
        await this.runClaudeTurn(state, assistantMessage, run, input, {
          accountOverride,
          accountId: account.id,
          promptOverride: continuationPrompt,
          claudeCrossAccountResume: {
            sourceJsonlPath: stagedJsonlPath,
            sourceDirToGuard: stageDir,
            beforeSnap,
            onNativeInitVerified: () => {
              nativeInitVerified = true;
            },
          },
          onFirstOutput: () => {
            if (nativeInitVerified) {
              emitNativeOnce();
            }
          },
        });
        if (run.cancelled) {
          return { continuityModeUsed: "native_resume" };
        }
        const afterSnap = await snapshotDirectoryState(stageDir);
        if (!snapshotsEqual(beforeSnap, afterSnap)) {
          markClaudeBinaryUnsafeForForkResume(binaryPath, prefixArgs);
          throw new ClaudeWriteIsolationError(
            "Claude cross-account --fork-session mutated staged source transcript directory",
          );
        }
        emitNativeOnce();
        return { continuityModeUsed: "native_resume" };
      } catch (err) {
        if (run.cancelled) throw err;
        const afterSnap = await snapshotDirectoryState(stageDir);
        const violatedIsolation =
          err instanceof ClaudeWriteIsolationError || !snapshotsEqual(beforeSnap, afterSnap);
        if (violatedIsolation) {
          markClaudeBinaryUnsafeForForkResume(binaryPath, prefixArgs);
        }
        const producedOutput =
          assistantMessage.text.length > textLenBefore ||
          assistantMessage.toolCalls.length > toolCountBefore;

        if (!violatedIsolation) {
          const kind = classifyProviderFailureForFallback("claude", err);
          if (kind === "failover" || kind === "transient") {
            throw err instanceof ProviderTurnFailure
              ? new ProviderTurnFailure(err.signal, {
                  continuityModeUsed: "native_resume",
                  cause: err,
                })
              : err;
          }
        }

        // Only fall back to context_handoff when no output has been emitted to the user yet.
        if (!producedOutput) {
          this.finalizeAttemptOrphans(state, assistantMessage, run.turnId, run.cancelled);
          await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
          if (!run.cancelled) {
            onContinuitySelected("context_handoff");
          }
          await this.runClaudeTurn(state, assistantMessage, run, input, {
            accountOverride,
            accountId: account.id,
            skipNativeResume: true,
            promptOverride: buildHandoffPrompt(),
          });
          return { continuityModeUsed: "context_handoff" };
        }
        throw err;
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    if (!run.cancelled) {
      onContinuitySelected("context_handoff");
    }
    await this.runClaudeTurn(state, assistantMessage, run, input, {
      accountOverride,
      accountId: account.id,
      skipNativeResume: true,
      promptOverride: buildHandoffPrompt(),
    });
    return { continuityModeUsed: "context_handoff" };
  }

  private async executeCodexRoutedAttempt(ctx: {
    state: ChatSessionState;
    assistantMessage: ChatMessage;
    run: ActiveTurnRun;
    input: TurnInput;
    account: { id: string };
    accountOverride: ProviderAccountLaunchOverride;
    isCrossAccountSwitch: boolean;
    resumedFromWait: boolean;
    buildHandoffPrompt: () => string;
    onContinuitySelected: (mode: ContinuityMode) => void;
  }): Promise<{ continuityModeUsed: ContinuityMode }> {
    const {
      state,
      assistantMessage,
      run,
      input,
      account,
      accountOverride,
      isCrossAccountSwitch,
      resumedFromWait,
      buildHandoffPrompt,
      onContinuitySelected,
    } = ctx;

    if (isCrossAccountSwitch) {
      if (!run.cancelled) {
        onContinuitySelected("context_handoff");
      }
      await this.runCodexTurn(state, assistantMessage, run, input, {
        accountOverride,
        accountId: account.id,
        skipNativeResume: true,
        promptOverride: buildHandoffPrompt(),
      });
      return { continuityModeUsed: "context_handoff" };
    }

    const hasPartialProgress =
      assistantMessage.text.trim().length > 0 || assistantMessage.toolCalls.length > 0;
    await this.runCodexTurn(state, assistantMessage, run, input, {
      accountOverride,
      accountId: account.id,
      ...(resumedFromWait && hasPartialProgress
        ? {
            promptOverride: `Continue fulfilling the previous user request seamlessly.\n\nOriginal request:\n${input.request ?? input.prompt}`,
          }
        : {}),
    });
    return { continuityModeUsed: "native_resume" };
  }

  private async executeAcpRoutedAttempt(provider: "gemini" | "antigravity", ctx: {
    isMidTurnFailover: boolean;
    state: ChatSessionState;
    assistantMessage: ChatMessage;
    run: ActiveTurnRun;
    input: TurnInput;
    account: { id: string; kind: string; label: string };
    accountOverride: ProviderAccountLaunchOverride;
    isCrossAccountSwitch: boolean;
    resumedFromWait: boolean;
    buildHandoffPrompt: () => string;
    onContinuitySelected: (mode: ContinuityMode) => void;
  }): Promise<{ continuityModeUsed: ContinuityMode }> {
    const {
      state,
      assistantMessage,
      run,
      input,
      account,
      accountOverride,
      isCrossAccountSwitch,
      resumedFromWait,
      buildHandoffPrompt,
      onContinuitySelected,
    } = ctx;
    const quotaGate = provider === "antigravity" ? new AgyQuotaGate() : undefined;
    const noOtherModelOn =
      account.kind === "isolated" || isCrossAccountSwitch
        ? { accountLabel: account.label }
        : undefined;

    if (!isCrossAccountSwitch) {
      const hasPartialProgress =
        assistantMessage.text.trim().length > 0 || assistantMessage.toolCalls.length > 0;
      await this.runAcpTurn(provider, state, assistantMessage, run, input, {
        quotaGate,
        accountOverride,
        accountId: account.id,
        noOtherModelOn,
        ...((resumedFromWait || (provider === "antigravity" && ctx.isMidTurnFailover)) && hasPartialProgress
          ? {
              promptOverride: `Continue fulfilling the previous user request seamlessly.\n\nOriginal request:\n${input.request ?? input.prompt}`,
            }
          : {}),
      });
      return { continuityModeUsed: "native_resume" };
    }

    // Never load another login's native session. Gemini CLI 0.74.1 also ignores the messages
    // in --session-file over ACP, so both CLIs receive the handoff in a fresh prompt.
    if (!run.cancelled) {
      onContinuitySelected("context_handoff");
    }
    await this.runAcpTurn(provider, state, assistantMessage, run, input, {
      quotaGate,
      accountOverride,
      accountId: account.id,
      noOtherModelOn,
      skipNativeResume: true,
      promptOverride: buildHandoffPrompt(),
    });
    return { continuityModeUsed: "context_handoff" };
  }

  private async resolveBinaryForProvider(
    provider: ProviderId,
    accountOverride?: ProviderAccountLaunchOverride,
  ): Promise<{ binaryPath: string; prefixArgs: string[]; env: Record<string, string> }> {
    const config = this.options.getConfig();
    const resolved = resolveProviderCommand(provider, config);
    const env = createProviderEnv(provider, config, {
      baseEnv: this.options.baseEnv,
      account: accountOverride,
    });
    const binaryPath = await resolveExecutablePath(resolved.binary, env);
    if (!binaryPath) {
      throw new Error(`Executable '${resolved.binary}' not found in PATH`);
    }
    return { binaryPath, prefixArgs: resolved.prefixArgs, env };
  }

  private async checkSpeed(state: ChatSessionState, input: TurnInput, opts: ProviderTurnExecutionOptions) {
    if (!input.speed) return;
    const available = input.model && await this.options.supportsSpeed?.(
      state.provider, input.model, input.speed, opts.accountOverride,
    );
    if (!available) {
      throw new Error("This account cannot confirm the selected speed. Choose Standard or refresh the model list.");
    }
    if (state.speed === input.speed) delete state.speedNotice;
  }

  private async runClaudeTurn(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    run: ActiveTurnRun,
    input: TurnInput,
    execOpts: ProviderTurnExecutionOptions = {},
  ): Promise<void> {
    run.finalReply = undefined;
    await this.checkSpeed(state, input, execOpts);
    const { binaryPath, prefixArgs, env } = await this.resolveBinaryForProvider(
      "claude",
      execOpts.accountOverride,
    );
    if (this.disposed || run.cancelled) return;
    run.onFirstLaunch?.({ binaryPath, prefixArgs, env, model: input.model });

    const args = [
      ...prefixArgs,
      "--print",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      // Claude echoes a message sent on stdin once it reads it, which confirms a steer.
      "--replay-user-messages",
    ];
    const forceHostCallback = input.mode !== "plan" && this.shouldForceHostPermissionCallback();
    const permissionMode = forceHostCallback ? CLAUDE_MODES.ask : CLAUDE_MODES[input.mode];
    args.push("--permission-mode", permissionMode);
    if (permissionMode !== "bypassPermissions") {
      // Restrict setting sources to user so an untrusted repo cannot widen a mode via project hooks/allow rules.
      args.push("--permission-prompt-tool", "stdio", "--setting-sources", "user");
    }

    // Isolated accounts have their own config folder, so hand them the user's servers.
    const userMcpServers =
      execOpts.accountOverride?.kind === "isolated" && this.accountManager
        ? await readUserClaudeMcpServers(this.accountManager.getUserClaudeConfigPath(), state.cwd)
        : {};
    args.push("--settings", JSON.stringify({ fastMode: input.speed === "fast" }));
    args.push(...claudeMcpArgs(run.agentTools, userMcpServers, input.mode));
    if (run.contextLimit) args.push("--autocompact", String(run.contextLimit));
    if (run.compact && (execOpts.skipNativeResume || execOpts.promptOverride || !isValidNativeSessionId(state.nativeId)))
      throw new Error("Claude cannot compact without the original chat.");

    if (input.model) {
      args.push("--model", input.model);
    }
    if (input.reasoningEffort) {
      args.push("--effort", input.reasoningEffort);
    }
    args.push(...directoryArgs("--add-dir", run.attachments?.directory));
    if (execOpts.claudeCrossAccountResume) {
      args.push(
        "--resume",
        execOpts.claudeCrossAccountResume.sourceJsonlPath,
        "--allow-account-switch",
        "--fork-session",
      );
    } else if (!execOpts.skipNativeResume && isValidNativeSessionId(state.nativeId)) {
      args.push("--resume", state.nativeId);
    }
    const resumeAt = journal(state)?.resumeAt;
    if (resumeAt && !execOpts.skipNativeResume) {
      if (execOpts.claudeCrossAccountResume) throw new Error("Resume the rewound chat on its original account.");
      args.push("--resume-session-at", resumeAt, "--fork-session");
    }
    const checkpointId = randomUUID();
    env["CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING"] = "true";
    const content = await claudeContent(
      execOpts.promptOverride ?? input.prompt,
      run.attachments?.images ?? [],
    );

    if (this.disposed || run.cancelled) return;
    const child = this.spawnProviderProcess(
      state,
      binaryPath,
      args,
      withConfirmEnv(withSessionEnv(withToolToken(env, run.agentTools), state), null),
    );
    registerTrackedChildGroup(child);
    run.child = child;
    const confirmations = new Map<string, AbortController>();
    const abortConfirmations = () => {
      for (const controller of confirmations.values()) controller.abort();
      confirmations.clear();
    };
    run.cancelHook = () => {
      abortConfirmations();
      writeNdjson(child, {
        type: "control_request",
        request_id: `cancel-${randomUUID()}`,
        request: { subtype: "interrupt" },
      });
    };

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk;
    });
    child.stdin.on("error", () => undefined);

    let streamedViaDeltas = false;
    let thinkingSeq = assistantMessage.thoughts?.length ?? 0;
    const activeThinkingBlocks = new Map<number, string>();
    const flushActiveThinkingBlocks = (): void => {
      for (const [, thoughtId] of activeThinkingBlocks) {
        if (assistantMessage.thoughts?.some((t) => t.id === thoughtId && !t.done)) {
          this.upsertThought(state, assistantMessage, run.turnId, { id: thoughtId, done: true });
        }
      }
      activeThinkingBlocks.clear();
    };
    const claudePlanBlockIds = new Set<string>();
    const claudeTaskIdToIndex = new Map<string, number>();
    const priorPlan = resolveClaudePriorPlan(state.messages, assistantMessage, {
      skipNativeResume: execOpts.skipNativeResume,
      nativeId: state.nativeId,
      planNativeId: this.claudePlanNativeId.get(state.sessionId),
    });
    let currentPlanEntries: ChatPlanEntry[] | undefined = priorPlan?.entries.length
      ? priorPlan.entries.map((e) => ({ ...e }))
      : undefined;
    if (currentPlanEntries?.length) {
      currentPlanEntries.forEach((_, idx) => claudeTaskIdToIndex.set(String(idx + 1), idx));
    }
    let sawToolSinceLastText = false;
    let sawResult = false;
    let sawErrorResult = false;
    let resultError: string | null = null;
    let lastErrorText: string | null = null;
    let nativeInitChecked = false;
    let nativeInitPassed = !execOpts.claudeCrossAccountResume;
    let pendingNativeSid: string | null = null;
    let nativeIdPersisted = false;
    let producedAnyOutput = false;
    let pendingInitCheck: Promise<void> | null = null;
    const claudeSignals: ClaudeFailureDetails = {};

    const commitNativeIdIfReady = () => {
      if (!run.cancelled && !nativeIdPersisted && pendingNativeSid && nativeInitPassed) {
        this.persistNativeId(state, pendingNativeSid, execOpts.accountId);
        nativeIdPersisted = true;
      }
    };

    // Steered messages that Claude has not said it read, by the uuid they were sent with.
    const unread = new Map<string, (outcome: SteerOutcome) => void>();
    let contextAvailable = false;
    let canCompact = false;
    let claudeModel: string | undefined;
    let capacity: number | undefined;
    let contextRequest: string | undefined;
    let nextContextCheck = 0;
    const requestContext = () => {
      contextRequest = randomUUID();
      writeNdjson(child, { type: "control_request", request_id: contextRequest, request: { subtype: "get_context_usage" } });
    };
    let sawInit = false;
    let inputClosed = false;
    let awaitingFollowUp = false;
    let followUpTimer: NodeJS.Timeout | undefined;
    const steer = (prompt: string): Promise<SteerOutcome> => {
      if (
        inputClosed || run.cancelled || this.disposed || !child.stdin.writable ||
        child.exitCode !== null || child.signalCode !== null ||
        claudeSignals.rateLimitInfo?.status === "rejected"
      ) {
        return Promise.resolve("unsupported");
      }
      const uuid = randomUUID();
      return new Promise((resolve) => {
        unread.set(uuid, resolve);
        writeNdjson(child, {
          type: "user",
          uuid,
          // Read after the running tool calls finish, without interrupting them.
          priority: "next",
          parent_tool_use_id: null,
          message: { role: "user", content: [{ type: "text", text: prompt }] },
        });
      });
    };
    const offerSteer = () => {
      if (sawInit && nativeInitPassed && !inputClosed && !run.cancelled) run.steer = steer;
    };
    const closeInput = () => {
      abortConfirmations();
      inputClosed = true;
      clearTimeout(followUpTimer);
      if (run.steer === steer) run.steer = undefined;
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    };
    const markRead = (uuid: unknown) => {
      if (typeof uuid !== "string") return;
      const settle = unread.get(uuid);
      if (!settle) return;
      unread.delete(uuid);
      settle("accepted");
      sawToolSinceLastText = true;
      if (awaitingFollowUp) {
        // Another turn has begun, and it needs a result of its own.
        awaitingFollowUp = false;
        sawResult = false;
        clearTimeout(followUpTimer);
      }
    };

    const buildClaudeFailure = (message: string, exitCode: number | null): ProviderTurnFailure =>
      new ProviderTurnFailure({
        provider: "claude",
        message,
        stderr: stderr.trim() || undefined,
        exitCode,
        claude: Object.keys(claudeSignals).length > 0 ? { ...claudeSignals } : undefined,
      });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let doneStarted = false;
      const finishOk = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const scheduleFollowUpTimeout = () => {
        clearTimeout(followUpTimer);
        followUpTimer = setTimeout(() => {
          if (confirmations.size > 0 && awaitingFollowUp && !run.cancelled && !inputClosed && !settled) {
            scheduleFollowUpTimeout();
            return;
          }
          closeInput();
        }, CLAUDE_STEER_PICKUP_MS);
      };

      const appendWithStepBreak = (chunk: string) => {
        producedAnyOutput = true;
        commitNativeIdIfReady();
        execOpts.onFirstOutput?.();
        const needsBreak = sawToolSinceLastText && assistantMessage.text.trim().length > 0;
        // Always clear on every text chunk so tool-first turns never insert \n\n after chunk 1.
        sawToolSinceLastText = false;
        this.appendDelta(state, assistantMessage, run.turnId, needsBreak ? `\n\n${chunk}` : chunk);
      };

      attachNdjsonReader(
        child,
        (msg) => {
          if (settled) return;
          if (msg["type"] === "user" && msg["isReplay"] === true) {
            this.closeTextBlock(state, assistantMessage, run);
            markRead(msg["uuid"]);
          }
          if (!inputClosed && contextRequest && msg.type === "control_response" &&
              isRecord(msg.response) && msg.response.request_id === contextRequest) {
            contextRequest = undefined;
            const measured = run.contextLimit ? this.contextDefaults.get(run.contextKey)?.measured : undefined;
            const usage = claudeUsage(msg.response.response, canCompact, capacity,
              measured?.account === (execOpts.accountId ?? null) ? measured : undefined);
            this.recordUsage(state, run, usage);
            if (!contextAvailable) closeInput();
            return;
          }
          if (input.speed && state.speed === input.speed && msg.type === "system") {
            if (msg.fast_mode_state === "off" || msg.fast_mode_state === "cooldown" ||
                (msg.subtype === "notification" && /fast mode.*(disabled|unavailable|cooldown)/i.test(String(msg.message)))) {
              state.speedNotice = "Claude Code reported that Fast was unavailable for this reply.";
            }
          }
          if (msg.type === "system" && msg.subtype === "compact_boundary") {
            run.compacted = true;
            contextRequest = undefined;
            this.recordUsage(state, run, undefined);
          }
          if (msg["type"] === "ai-title") this.providerTitle(state, msg["aiTitle"]);
          if (state.pendingDirectoryChange && msg["type"] === "system" && msg["subtype"] === "init" &&
              directoryMismatch(msg["cwd"], state.cwd)) {
            run.cancelHook?.();
            child.stdin.end();
            finishErr(new Error("Claude opened a different working directory"));
            return;
          }
          if (msg["type"] === "system" && msg["subtype"] === "init" && typeof msg["permissionMode"] === "string") {
            const started = msg["permissionMode"] === "default" ? "manual" : msg["permissionMode"];
            if (started !== permissionMode) {
              run.cancelHook?.();
              child.stdin.end();
              finishErr(
                new Error(
                  `Claude started in its ${started} mode instead of ${permissionMode}, so the message was stopped. Choose another permission or model and send it again.`,
                ),
              );
              return;
            }
          }
          const type = msg["type"];
          if (type === "system") {
            if (msg["subtype"] === "api_retry") {
              const usageLimit = isRecord(msg["usage_limit"])
                ? msg["usage_limit"]
                : isRecord(msg["usageLimit"])
                  ? msg["usageLimit"]
                  : null;
              if (usageLimit) {
                const rawResets = readResetsAt(usageLimit) ?? null;
                claudeSignals.apiRetryUsageLimit = { resetsAt: rawResets };
                const errMsg =
                  typeof msg["error"] === "string"
                    ? msg["error"]
                    : typeof msg["message"] === "string"
                      ? msg["message"]
                      : "Claude usage limit retry watchdog aborted";
                finishErr(buildClaudeFailure(errMsg, null));
                void terminateProcessGroup(child, 200);
                return;
              }
            }
            if (typeof msg["session_id"] === "string" && msg["session_id"]) {
              const sid = msg["session_id"];
              pendingNativeSid = sid;
              const crossResume = execOpts.claudeCrossAccountResume;
              if (crossResume && !nativeInitChecked) {
                nativeInitChecked = true;
                pendingInitCheck = snapshotDirectoryState(crossResume.sourceDirToGuard).then(
                  (afterSnap) => {
                    if (settled || run.cancelled) return;
                    if (!snapshotsEqual(crossResume.beforeSnap, afterSnap)) {
                      finishErr(
                        new ClaudeWriteIsolationError(
                          "Claude cross-account --fork-session mutated staged source transcript directory",
                        ),
                      );
                      void terminateProcessGroup(child, 200);
                      return;
                    }
                    nativeInitPassed = true;
                    crossResume.onNativeInitVerified();
                    if (producedAnyOutput) {
                      commitNativeIdIfReady();
                    }
                    offerSteer();
                  },
                );
              }
            }
            if (msg["subtype"] === "init") {
              claudeModel = typeof msg.model === "string" ? msg.model : undefined;
              contextAvailable = typeof msg.claude_code_version === "string";
              canCompact = Array.isArray(msg.slash_commands) && msg.slash_commands.includes("compact");
              sawInit = true;
              offerSteer();
            }
            return;
          }

          if (type === "rate_limit_event") {
            const info = isRecord(msg["rate_limit_info"])
              ? msg["rate_limit_info"]
              : isRecord(msg["rateLimitInfo"])
                ? msg["rateLimitInfo"]
                : null;
            if (info) {
              const status = typeof info["status"] === "string" ? info["status"] : undefined;
              const resetsAt = readResetsAt(info) ?? null;
              this.options.onUsage?.("claude", execOpts.accountId, info);
              claudeSignals.rateLimitInfo = { status, resetsAt };
            }
            return;
          }

          if (type === "stream_event" && isRecord(msg["event"])) {
            const ev = msg["event"];
            const isSubagentEvent = Boolean(msg["parent_tool_use_id"]);
            if (
              ev["type"] === "content_block_start" &&
              isRecord(ev["content_block"]) &&
              ev["content_block"]["type"] === "tool_use"
            ) {
              const block = ev["content_block"];
              const id = typeof block["id"] === "string" ? block["id"] : "";
              const name = typeof block["name"] === "string" ? block["name"] : "Tool";
              if (!isSubagentEvent) flushActiveThinkingBlocks();
              if (id) {
                producedAnyOutput = true;
                commitNativeIdIfReady();
                execOpts.onFirstOutput?.();
                sawToolSinceLastText = true;
                const info = summarizeInput(block["input"]);
                this.upsertToolCall(state, assistantMessage, run.turnId, {
                  id,
                  name,
                  kind: classifyToolKind(name),
                  status: "running",
                  summary: info.summary === "{}" ? "" : info.summary,
                  input: info.formatted,
                });
              }
            } else if (
              !isSubagentEvent &&
              ev["type"] === "content_block_delta" &&
              isRecord(ev["delta"]) &&
              ev["delta"]["type"] === "thinking_delta" &&
              typeof ev["delta"]["thinking"] === "string"
            ) {
              producedAnyOutput = true;
              commitNativeIdIfReady();
              execOpts.onFirstOutput?.();
              const blockIdx = typeof ev["index"] === "number" ? ev["index"] : 0;
              let thoughtId = activeThinkingBlocks.get(blockIdx);
              if (!thoughtId) {
                thoughtId = `claude-think-${++thinkingSeq}`;
                activeThinkingBlocks.set(blockIdx, thoughtId);
              }
              this.upsertThought(state, assistantMessage, run.turnId, {
                id: thoughtId,
                delta: ev["delta"]["thinking"],
              });
            } else if (
              !isSubagentEvent &&
              (ev["type"] === "message_start" || ev["type"] === "message_stop")
            ) {
              flushActiveThinkingBlocks();
            } else if (
              !isSubagentEvent &&
              ev["type"] === "content_block_stop" &&
              typeof ev["index"] === "number"
            ) {
              this.closeTextBlock(state, assistantMessage, run);
              const thoughtId = activeThinkingBlocks.get(ev["index"]);
              if (thoughtId) {
                activeThinkingBlocks.delete(ev["index"]);
                if (assistantMessage.thoughts?.some((t) => t.id === thoughtId && !t.done)) {
                  this.upsertThought(state, assistantMessage, run.turnId, { id: thoughtId, done: true });
                }
              }
            } else if (
              ev["type"] === "content_block_delta" &&
              isRecord(ev["delta"]) &&
              ev["delta"]["type"] === "text_delta" &&
              typeof ev["delta"]["text"] === "string"
            ) {
              if (!isSubagentEvent) flushActiveThinkingBlocks();
              if (claudeSignals.rateLimitInfo?.status === "rejected") {
                lastErrorText = `${lastErrorText ?? ""}${ev["delta"]["text"]}`;
              } else {
                streamedViaDeltas = true;
                if (!isSubagentEvent && typeof ev["index"] === "number") run.streamingBlock = true;
                appendWithStepBreak(ev["delta"]["text"]);
              }
            }
            return;
          }

          if (type === "assistant") {
            if (!msg["parent_tool_use_id"] && typeof msg["uuid"] === "string" && isValidNativeSessionId(msg["uuid"])) {
              run.anchor = { messageId: "msg-" + run.turnId.slice(5), start: checkpointId, end: msg["uuid"] };
            }
            let hasErrorOnMessage = false;
            if (typeof msg["error"] === "string" && msg["error"]) {
              claudeSignals.assistantError = msg["error"];
              hasErrorOnMessage = true;
            } else if (isRecord(msg["message"]) && typeof msg["message"]["error"] === "string") {
              claudeSignals.assistantError = msg["message"]["error"];
              hasErrorOnMessage = true;
            }
            if (isRecord(msg["message"])) {
              const content = msg["message"]["content"];
              if (Array.isArray(content)) {
                for (const block of content) {
                  if (!isRecord(block)) continue;
                  if (!msg["parent_tool_use_id"] && block["type"] === "thinking" && typeof block["thinking"] === "string" && block["thinking"].trim()) {
                    const clipped = block["thinking"].slice(0, MAX_THOUGHT_CHARS).trim();
                    const alreadyStreamed = assistantMessage.thoughts?.some((t) => t.text.trim() === clipped);
                    if (!alreadyStreamed) {
                      producedAnyOutput = true;
                      commitNativeIdIfReady();
                      execOpts.onFirstOutput?.();
                      this.upsertThought(state, assistantMessage, run.turnId, {
                        id: `claude-think-msg-${assistantMessage.thoughts?.length ?? 0}`,
                        text: block["thinking"],
                        done: true,
                      });
                    }
                  } else if (block["type"] === "text" && typeof block["text"] === "string") {
                    if (hasErrorOnMessage || claudeSignals.rateLimitInfo?.status === "rejected") {
                      lastErrorText = block["text"];
                    } else if (!streamedViaDeltas) {
                      appendWithStepBreak(block["text"]);
                    }
                  } else if (block["type"] === "tool_use") {
                    producedAnyOutput = true;
                    commitNativeIdIfReady();
                    execOpts.onFirstOutput?.();
                    sawToolSinceLastText = true;
                    // A long turn can include many tool calls. Only sample the parent conversation.
                    if (!msg.parent_tool_use_id && contextAvailable && !contextRequest && !inputClosed &&
                        !run.cancelled && child.stdin.writable && Date.now() >= nextContextCheck) {
                      nextContextCheck = Date.now() + 30_000;
                      requestContext();
                    }
                    const id = typeof block["id"] === "string" ? block["id"] : `tc-${randomUUID()}`;
                    const name = typeof block["name"] === "string" ? block["name"] : "Tool";
                    const info = summarizeInput(block["input"]);
                    this.upsertToolCall(state, assistantMessage, run.turnId, {
                      id,
                      name,
                      kind: classifyToolKind(name),
                      status: "running",
                      summary: info.summary === "{}" ? "" : info.summary,
                      input: info.formatted,
                    });
                    if (!msg["parent_tool_use_id"] && !claudePlanBlockIds.has(id) && isRecord(block["input"])) {
                      const commitClaudePlan = (entries: ChatPlanEntry[]) => {
                        currentPlanEntries = entries;
                        const planSid = execOpts.skipNativeResume
                          ? pendingNativeSid
                          : (pendingNativeSid ?? state.nativeId);
                        if (planSid) this.claudePlanNativeId.set(state.sessionId, planSid);
                        this.updatePlan(state, assistantMessage, run.turnId, entries);
                      };
                      if (/^todo_?write$/i.test(name)) {
                        const entries = extractPlanEntries(block["input"]["todos"]);
                        if (entries) {
                          claudePlanBlockIds.add(id);
                          claudeTaskIdToIndex.clear();
                          entries.forEach((_, idx) => claudeTaskIdToIndex.set(String(idx + 1), idx));
                          commitClaudePlan(entries);
                        }
                      } else if (/^task_?create$/i.test(name)) {
                        const subject = nonEmptyString(block["input"]["subject"]);
                        if (subject) {
                          claudePlanBlockIds.add(id);
                          const existing = currentPlanEntries ?? [];
                          const nextIndex = existing.length;
                          const explicitId = nonEmptyString(block["input"]["id"]) ?? String(nextIndex + 1);
                          claudeTaskIdToIndex.set(explicitId, nextIndex);
                          commitClaudePlan([
                            ...existing,
                            { content: subject, status: "pending" },
                          ]);
                        }
                      } else if (/^task_?update$/i.test(name)) {
                        const taskInput = block["input"];
                        const rawTaskId = taskInput["taskId"];
                        const key =
                          typeof rawTaskId === "string" && rawTaskId.trim()
                            ? rawTaskId.trim()
                            : typeof rawTaskId === "number" && Number.isInteger(rawTaskId) && rawTaskId >= 1
                              ? String(rawTaskId)
                              : null;
                        const existing = currentPlanEntries;
                        if (key && existing) {
                          const mappedIdx = claudeTaskIdToIndex.get(key);
                          const numericFallback = /^\d+$/.test(key) ? Number(key) - 1 : -1;
                          const targetIdx = mappedIdx !== undefined ? mappedIdx : numericFallback;
                          if (targetIdx >= 0 && targetIdx < existing.length) {
                            claudePlanBlockIds.add(id);
                            const nextStatus = taskInput["status"];
                            const nextSubject = nonEmptyString(taskInput["subject"]);
                            const next = existing.map((e, i) =>
                              i === targetIdx
                                ? {
                                    ...e,
                                    ...(typeof nextStatus === "string" ? { status: normalizePlanStatus(nextStatus) } : {}),
                                    ...(nextSubject ? { content: nextSubject } : {}),
                                  }
                                : e,
                            );
                            commitClaudePlan(next);
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
            return;
          }

          if (type === "user" && isRecord(msg["message"])) {
            const content = msg["message"]["content"];
            if (Array.isArray(content)) {
              for (const block of content) {
                if (!isRecord(block) || block["type"] !== "tool_result") continue;
                const toolUseId = typeof block["tool_use_id"] === "string" ? block["tool_use_id"] : "";
                if (!toolUseId) continue;
                const isError = block["is_error"] === true;
                const outText =
                  typeof block["content"] === "string"
                    ? block["content"]
                    : JSON.stringify(block["content"] ?? "");
                const existing = assistantMessage.toolCalls.find((t) => t.id === toolUseId);
                this.upsertToolCall(state, assistantMessage, run.turnId, {
                  id: toolUseId,
                  name: existing?.name ?? "Tool",
                  status: isError ? "error" : "done",
                  summary: existing?.summary ?? "",
                  output: truncateText(outText),
                });
              }
            }
            return;
          }

          if (type === "control_cancel_request") {
            const reqId = typeof msg["request_id"] === "string" ? msg["request_id"] : "";
            if (reqId) confirmations.get(reqId)?.abort();
            return;
          }

          if (type === "control_request" && isRecord(msg["request"])) {
            const reqId = typeof msg["request_id"] === "string" ? msg["request_id"] : "";
            const req = msg["request"];
            if (req["subtype"] === "can_use_tool" && reqId) {
              const toolName =
                typeof req["tool_name"] === "string" ? req["tool_name"] : "Tool";
              const info = summarizeInput(req["input"], { allowProse: false });
              const denyInfo: { reason?: string } = {};
              void this.requestPermissionFromUser(state, run.turnId, input.mode, {
                toolName,
                summary: info.summary || `Run ${toolName}`,
                command: info.command,
                filePath: info.filePath,
                cwd: info.cwd,
                input: info.formatted,
                rawInput: info.rawInput,
                denyInfo,
              }).then((decision) => {
                const allow = decision === "allow_once" || decision === "allow_session";
                writeNdjson(child, {
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: allow
                      ? {
                          behavior: "allow",
                          updatedInput: isRecord(req["input"]) ? req["input"] : {},
                        }
                      : {
                          behavior: "deny",
                          message: denyInfo.reason || "Denied by user",
                        },
                  },
                });
              });
            } else if (req["subtype"] === "elicitation" && reqId) {
              const replyElicitation = (response: Record<string, unknown>) =>
                writeNdjson(child, {
                  type: "control_response",
                  response: { subtype: "success", request_id: reqId, response },
                });
              const form = claudeHelperForm.safeParse(req);
              if (
                req["mcp_server_name"] !== "google_helper" ||
                !form.success ||
                settled ||
                run.cancelled ||
                inputClosed
              ) {
                replyElicitation({ action: "decline" });
                return;
              }
              if (confirmations.has(reqId)) return;
              const controller = new AbortController();
              confirmations.set(reqId, controller);
              void this.requestGoogleHelperConfirmation(
                state,
                run.turnId,
                form.data.message,
                form.data.requested_schema.properties.approval_choice.title,
                controller.signal,
              ).then((decision) => {
                confirmations.delete(reqId);
                if (!controller.signal.aborted && !run.cancelled && !settled) {
                  replyElicitation(
                    decision === "allow_once"
                      ? { action: "accept", content: { approval_choice: "ALLOW_ONCE" } }
                      : { action: "decline" },
                  );
                }
                if (awaitingFollowUp && confirmations.size === 0 && !run.cancelled && !inputClosed && !settled) {
                  scheduleFollowUpTimeout();
                }
              });
            }
            return;
          }

          if (type === "result") {
            flushActiveThinkingBlocks();
            sawResult = true;
            run.finalReply = typeof msg["result"] === "string" ? msg["result"] : undefined;
            if (typeof msg["session_id"] === "string" && msg["session_id"]) {
              pendingNativeSid = msg["session_id"];
            }
            if (typeof msg["api_error_status"] === "number") {
              claudeSignals.resultApiErrorStatus = msg["api_error_status"];
            }
            if (typeof msg["terminal_reason"] === "string") {
              claudeSignals.resultTerminalReason = msg["terminal_reason"];
            }
            const hasFailureSignal =
              msg["is_error"] === true ||
              claudeSignals.rateLimitInfo?.status === "rejected" ||
              claudeSignals.assistantError === "rate_limit" ||
              claudeSignals.assistantError === "authentication_failed";
            if (hasFailureSignal) {
              const candidateText = extractClaudeResultError(msg, lastErrorText);
              if (msg["is_error"] === true || candidateText) {
                sawErrorResult = true;
                if (candidateText) {
                  resultError = candidateText;
                }
              }
            } else if (!streamedViaDeltas && !assistantMessage.text && typeof msg["result"] === "string") {
              appendWithStepBreak(msg["result"]);
            }
            awaitingFollowUp = false;
            if (Array.isArray(msg["user_message_uuids"])) msg["user_message_uuids"].forEach(markRead);
            const abandoned = hasFailureSignal || run.cancelled;
            if (unread.size > 0 && !abandoned) {
              // A message Claude has not read yet starts a turn of its own, which may ask for
              // permission, so stdin stays open for it.
              awaitingFollowUp = true;
              sawToolSinceLastText = true;
              scheduleFollowUpTimeout();
              return;
            }
            abortConfirmations();
            if (!abandoned && contextAvailable && !inputClosed && child.stdin.writable) {
              // Query the same live process before closing it. Older builds may not answer.
              run.steer = undefined;
              contextAvailable = false;
              const modelUsage = claudeModel && isRecord(msg.modelUsage) ? msg.modelUsage[claudeModel] : undefined;
              const max = isRecord(modelUsage) ? modelUsage.contextWindow : undefined;
              capacity = typeof max === "number" && Number.isSafeInteger(max) ? max : undefined;
              followUpTimer = setTimeout(() => {
                this.recordUsage(state, run, undefined);
                closeInput();
              }, 2000);
              requestContext();
              return;
            }
            closeInput();
            abortConfirmations();
            // Claude would still run a message queued behind a stopped or failed turn.
            if (unread.size > 0) void terminateProcessGroup(child, 200);
          }
        },
        (oversizedErr) => {
          finishErr(oversizedErr);
          void terminateProcessGroup(child, 200);
        },
      );

      const handleDone = async (code: number | null) => {
        if (doneStarted) return;
        doneStarted = true;
        if (pendingInitCheck) {
          await pendingInitCheck.catch(() => undefined);
        }
        if (settled) return;
        if (run.cancelled) {
          finishOk();
          return;
        }
        if (sawErrorResult) {
          finishErr(
            buildClaudeFailure(
              resultError || stderr.trim() || "Claude returned an error result",
              code,
            ),
          );
          return;
        }
        if (
          claudeSignals.rateLimitInfo?.status === "rejected" ||
          claudeSignals.assistantError === "rate_limit" ||
          claudeSignals.assistantError === "authentication_failed"
        ) {
          finishErr(
            buildClaudeFailure(
              lastErrorText ||
                stderr.trim() ||
                `Claude error (${claudeSignals.assistantError ?? "rate_limit"})`,
              code,
            ),
          );
          return;
        }
        if (code !== 0 && !sawResult) {
          finishErr(
            buildClaudeFailure(
              stderr.trim() || `claude exited with status ${code ?? "unknown"}`,
              code,
            ),
          );
          return;
        }
        commitNativeIdIfReady();
        finishOk();
      };

      child.once("error", (err) => finishErr(err));
      child.once("close", (code) => {
        void handleDone(code);
      });
      // Settle on exit + brief drain timer so a grandchild holding stdout can never hang the session.
      child.once("exit", (code) => {
        const drain = setTimeout(() => {
          try {
            child.stdout.destroy();
            child.stderr.destroy();
          } catch {
            // ignore
          }
          void handleDone(code);
        }, EXIT_DRAIN_MS);
        drain.unref();
      });

      writeNdjson(child, {
        type: "user",
        uuid: checkpointId,
        message: { role: "user", content },
      });
    }).finally(async () => {
      abortConfirmations();
      flushActiveThinkingBlocks();
      inputClosed = true;
      clearTimeout(followUpTimer);
      if (run.steer === steer) run.steer = undefined;
      for (const settle of unread.values()) settle("unknown");
      unread.clear();
      await terminateProcessGroup(child, 300);
      if (run.child === child) {
        run.child = undefined;
        run.cancelHook = undefined;
      }
    });
  }

  private async runCodexTurn(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    run: ActiveTurnRun,
    input: TurnInput,
    execOpts: ProviderTurnExecutionOptions = {},
  ): Promise<void> {
    const userMessageId = "msg-" + run.turnId.slice(5);
    run.anchor = undefined;
    run.finalReply = undefined;
    await this.checkSpeed(state, input, execOpts);
    const { binaryPath, prefixArgs, env } = await this.resolveBinaryForProvider(
      "codex",
      execOpts.accountOverride,
    );
    if (this.disposed || run.cancelled) return;
    run.onFirstLaunch?.({ binaryPath, prefixArgs, env, model: input.model });

    if (run.compact && (prefixArgs.includes("exec") || execOpts.skipNativeResume || !state.nativeId))
      throw new Error("Codex cannot compact without the original thread.");
    if (prefixArgs.includes("exec")) {
      await this.runCodexExecJsonTurn(
        binaryPath,
        prefixArgs,
        env,
        state,
        assistantMessage,
        run,
        input,
        execOpts,
      );
      return;
    }

    const args = prefixArgs.includes("app-server")
      ? [...prefixArgs]
      : [...prefixArgs, "app-server"];

    // Snapshot sandbox policy once before spawn so mid-turn workspace toggles cannot race
    // between the outer Seatbelt wrapper and Codex's `thread/start` sandbox parameter.
    const effectiveSandbox = this.effectiveSandboxMode(state);
    const child = this.spawnProviderProcess(
      state,
      binaryPath,
      args,
      withConfirmEnv(withSessionEnv(withToolToken(env, run.agentTools), state), null),
      { sandboxMode: effectiveSandbox, readOnly: input.mode === "plan" },
    );
    registerTrackedChildGroup(child);
    run.child = child;

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk;
    });
    child.stdin.on("error", () => undefined);

    let nextId = 1;
    let closedError: Error | null = null;
    const pendingRpc = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    const startedItemsById = new Map<string, Record<string, unknown>>();
    const attemptToolNonce = randomUUID().slice(0, 8);
    const attemptToolIdMap = new Map<string, string>();
    const resolveCodexToolId = (rawId: string): string => {
      const mapped = attemptToolIdMap.get(rawId);
      if (mapped) return mapped;
      const collides = assistantMessage.toolCalls.some((t) => t.id === rawId);
      const next = collides ? `${rawId}#${attemptToolNonce}` : rawId;
      attemptToolIdMap.set(rawId, next);
      return next;
    };
    const attemptThoughtIdMap = new Map<string, string>();
    let codexThoughtSeq = assistantMessage.thoughts?.length ?? 0;
    let activeFallbackThoughtId: string | null = null;
    const resolveCodexThoughtId = (rawId?: string): string => {
      if (rawId?.trim()) {
        const key = `codex-${rawId.trim()}`;
        const mapped = attemptThoughtIdMap.get(key);
        if (mapped) return mapped;
        const collides = assistantMessage.thoughts?.some((t) => t.id === key);
        const next = collides ? `${key}#${attemptToolNonce}` : key;
        attemptThoughtIdMap.set(key, next);
        return next;
      }
      if (!activeFallbackThoughtId) {
        activeFallbackThoughtId = `codex-reason-${++codexThoughtSeq}#${attemptToolNonce}`;
      }
      return activeFallbackThoughtId;
    };
    const finishCodexThoughts = (): void => {
      activeFallbackThoughtId = null;
      for (const thought of assistantMessage.thoughts ?? []) {
        if (!thought.done) {
          this.upsertThought(state, assistantMessage, run.turnId, { id: thought.id, done: true });
        }
      }
    };
    const confirmations = new Map<unknown, AbortController>();
    let activeThreadId: string | undefined;
    let activeTurnId: string | undefined;
    let codexNativePersisted = false;
    let sawToolSinceLastText = false;
    const commitCodexNativeId = () => {
      if (!run.cancelled && !codexNativePersisted && activeThreadId) {
        this.persistNativeId(state, activeThreadId, execOpts.accountId);
        codexNativePersisted = true;
      }
    };
    let turnOver = false;
    let steered = false;
    const steering = new Set<Promise<SteerOutcome>>();

    const extractCodexFailure = (
      errObj: Record<string, unknown> | null,
      fallbackMsg: string,
      opts?: { execEventType?: "error" | "turn.failed"; exitCode?: number | null },
    ): ProviderTurnFailure => {
      const baseMsg =
        errObj && typeof errObj["message"] === "string" && errObj["message"].trim()
          ? errObj["message"]
          : fallbackMsg;
      const stringDetails =
        errObj && typeof errObj["additionalDetails"] === "string" && errObj["additionalDetails"].trim()
          ? errObj["additionalDetails"].trim()
          : "";
      const msg = stringDetails && !baseMsg.includes(stringDetails)
        ? `${baseMsg} (${stringDetails})`
        : baseMsg;
      const dataObj = errObj && isRecord(errObj["data"]) ? errObj["data"] : null;
      const detailsObj =
        errObj && isRecord(errObj["additionalDetails"]) ? errObj["additionalDetails"] : null;
      const codexErrorInfo =
        errObj?.["codexErrorInfo"] ?? dataObj?.["codexErrorInfo"] ?? undefined;
      const resetsAt =
        readResetsAt(errObj) ?? readResetsAt(detailsObj) ?? readResetsAt(dataObj);
      const rpcErrorCode =
        errObj && typeof errObj["code"] === "number" ? errObj["code"] : undefined;

      const codexDetails: CodexFailureDetails = {};
      if (codexErrorInfo !== undefined) codexDetails.codexErrorInfo = codexErrorInfo;
      if (resetsAt !== undefined) codexDetails.resetsAt = resetsAt;
      if (rpcErrorCode !== undefined) codexDetails.rpcErrorCode = rpcErrorCode;
      if (opts?.execEventType) codexDetails.execEventType = opts.execEventType;

      return new ProviderTurnFailure({
        provider: "codex",
        message: msg,
        stderr: stderr.trim() || undefined,
        exitCode: opts?.exitCode ?? null,
        codex: Object.keys(codexDetails).length > 0 ? codexDetails : undefined,
      });
    };

    const sendRpc = (method: string, params?: unknown): Promise<unknown> => {
      if (run.cancelled) {
        return Promise.reject(new Error("Turn cancelled"));
      }
      if (closedError) {
        return Promise.reject(closedError);
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        // A form can follow the start response in the same read, before await resumes.
        pendingRpc.set(id, { reject, resolve: (result) => {
          if (method === "turn/start" && isRecord(result) && isRecord(result.turn) &&
              typeof result.turn.id === "string" && result.turn.id) {
            activeTurnId = result.turn.id;
            commitCodexNativeId();
            if (activeThreadId === state.nativeId && !run.compact) {
              run.anchor = { messageId: userMessageId, start: activeTurnId, end: activeTurnId };
            }
          }
          resolve(result);
        } });
        writeNdjson(child, params !== undefined ? { id, method, params } : { id, method });
      });
    };

    const steer = (prompt: string): Promise<SteerOutcome> => {
      if (
        turnOver || closedError || run.cancelled || this.disposed || !child.stdin.writable ||
        child.exitCode !== null || child.signalCode !== null
      ) {
        return Promise.resolve("unsupported");
      }
      steered = true;
      const sent: Promise<SteerOutcome> = sendRpc("turn/steer", {
        threadId: activeThreadId,
        input: codexInput(prompt, []),
        // Codex refuses the message when this is no longer the running turn.
        expectedTurnId: activeTurnId,
      }).then(
        () => "accepted" as const,
        (err: unknown) => {
          // Only an answer that refuses the request proves the message did not arrive.
          const code = err instanceof ProviderTurnFailure ? err.signal.codex?.rpcErrorCode : undefined;
          return code !== undefined && RPC_REFUSALS.has(code) ? "unsupported" : "unknown";
        },
      );
      steering.add(sent);
      void sent.then(() => steering.delete(sent));
      return sent;
    };
    const endSteering = () => {
      turnOver = true;
      for (const controller of confirmations.values()) controller.abort();
      if (run.steer === steer) run.steer = undefined;
    };

    run.cancelHook = () => {
      if (activeThreadId && activeTurnId) {
        writeNdjson(child, {
          id: nextId++,
          method: "turn/interrupt",
          params: { threadId: activeThreadId, turnId: activeTurnId },
        });
      }
    };

    let resolveTurnDone!: () => void;
    let rejectTurnDone!: (err: Error) => void;
    const turnDone = new Promise<void>((resolve, reject) => {
      resolveTurnDone = resolve;
      rejectTurnDone = reject;
    });
    turnDone.catch(() => undefined);

    attachNdjsonReader(
      child,
      (msg) => {
        if (typeof msg["id"] === "number" && !("method" in msg) && pendingRpc.has(msg["id"])) {
          const slot = pendingRpc.get(msg["id"])!;
          pendingRpc.delete(msg["id"]);
          if (msg["error"]) {
            slot.reject(
              extractCodexFailure(
                isRecord(msg["error"]) ? msg["error"] : null,
                "Codex RPC error",
              ),
            );
          } else {
            slot.resolve(msg["result"]);
          }
          return;
        }

        // Also handle codex exec --json error / turn.failed payloads if emitted on stdout
        if (msg["type"] === "error" || msg["type"] === "turn.failed") {
          const errObj = isRecord(msg["error"]) ? msg["error"] : msg;
          endSteering();
          rejectTurnDone(
            extractCodexFailure(errObj, "Codex turn failed", {
              execEventType: msg["type"],
            }),
          );
          return;
        }

        const method = typeof msg["method"] === "string" ? msg["method"] : "";
        const params = isRecord(msg["params"]) ? msg["params"] : {};

        if (method === "account/rateLimits/updated") {
          this.options.onUsage?.("codex", execOpts.accountId, params);
        }
        if (method === "thread/name/updated" && activeThreadId && params["threadId"] === activeThreadId) {
          this.providerTitle(state, params["threadName"]);
        }
        if (method === "serverRequest/resolved" && params.threadId === activeThreadId) {
          confirmations.get(params.requestId)?.abort();
          return;
        }
        // Server -> client requests (have both id and method)
        if (method && msg["id"] !== undefined) {
          if (
            method === "item/commandExecution/requestApproval" ||
            method === "item/fileChange/requestApproval"
          ) {
            const isCommand = method.includes("command");
            const toolName = isCommand ? "Command" : "FileChange";
            const itemId = typeof params["itemId"] === "string" ? params["itemId"] : "";
            const startedItem = itemId ? startedItemsById.get(itemId) : undefined;
            const merged = startedItem ? { ...startedItem, ...params } : params;
            const reason = typeof params["reason"] === "string" ? params["reason"] : "";
            // Under Workspace-Write OS sandbox, never allow Codex to escalate outside its sandbox.
            if (
              effectiveSandbox === "workspace-write"
              && (
                params["additionalPermissions"] != null
                || merged["with_escalated_permissions"] === true
                || merged["sandbox_permissions"] === "require_escalated"
                || /escalat|outside.*sandbox/i.test(reason)
              )
            ) {
              writeNdjson(child, { id: msg["id"], result: { decision: "decline" } });
              return;
            }
            const info = summarizeInput(merged, { allowProse: false });
            const summary = reason
              ? `${reason}${info.summary ? ` — ${info.summary}` : ""}`
              : info.summary || `Approve ${toolName}`;

            void this.requestPermissionFromUser(state, run.turnId, input.mode, {
              toolName,
              category: isCommand ? "command" : "edit",
              summary,
              command: info.command,
              filePath: info.filePath,
              cwd: info.cwd,
              input: info.formatted,
              rawInput: merged,
            }).then((decision) => {
              // Always reply "accept" (not "acceptForSession") so Gomsoon's exact SHA-256 scope key
              // enforces session grants rather than delegating to a broader provider-side rule.
              const codexDecision =
                decision === "allow_once" || decision === "allow_session" ? "accept" : "decline";
              writeNdjson(child, { id: msg["id"], result: { decision: codexDecision } });
            });
            return;
          }

          // Codex asks before running an MCP tool through this request.
          if (method === "mcpServer/elicitation/request") {
            const meta = isRecord(params["_meta"]) ? params["_meta"] : {};
            const schema = params.requestedSchema;
            const hasChoice = isRecord(schema) && isRecord(schema.properties) && "approval_choice" in schema.properties;
            if (params.serverName === "google_helper" && (hasChoice || meta.codex_approval_kind !== "mcp_tool_call")) {
              const id = msg["id"];
              const form = helperForm.safeParse(params);
              if (!form.success || meta.codex_approval_kind != null || turnOver || run.cancelled ||
                  !activeThreadId || params.threadId !== activeThreadId ||
                  (params.turnId != null && params.turnId !== activeTurnId)) {
                writeNdjson(child, { id, result: { action: "decline" } });
                return;
              }
              if (confirmations.has(id)) return;
              const controller = new AbortController();
              confirmations.set(id, controller);
              void this.requestGoogleHelperConfirmation(
                state,
                run.turnId,
                form.data.message,
                form.data.requestedSchema.properties.approval_choice.title,
                controller.signal,
              ).then((decision) => {
                confirmations.delete(id);
                if (controller.signal.aborted || run.cancelled || turnOver) return;
                writeNdjson(child, {
                  id,
                  result: decision === "allow_once"
                    ? { action: "accept", content: { approval_choice: "ALLOW_ONCE" } }
                    : { action: "decline" },
                });
              });
              return;
            }
            if (meta["codex_approval_kind"] === "mcp_tool_call") {
              const server = String(params["serverName"] ?? "MCP");
              const answer = (accept: boolean) =>
                writeNdjson(child, {
                  id: msg["id"],
                  result: accept ? { action: "accept", content: {} } : { action: "decline" },
                });
              // The daemon applies the access mode to its own tools.
              if (server === AGENT_TOOLS_SERVER && run.agentTools) {
                answer(true);
                return;
              }
              const summary = String(params["message"] ?? `Allow an MCP tool from ${server}`);
              void this.requestPermissionFromUser(state, run.turnId, input.mode, {
                toolName: `MCP ${server}`,
                summary,
                input: JSON.stringify(meta["tool_params"] ?? {}),
                rawInput: { server, summary, params: meta["tool_params"] },
              }).then((decision) => answer(decision !== "deny"));
              return;
            }
            writeNdjson(child, { id: msg["id"], result: { action: "decline" } });
            return;
          }

          // Never silently drop unknown server->client requests (prevents hung turns).
          writeNdjson(child, {
            id: msg["id"],
            error: { code: -32601, message: `Unsupported server request: ${method}` },
          });
          return;
        }

        // Codex also streams subagent notifications on this connection. Only
        // the parent can write to this reply or end the shared process.
        if (typeof params["threadId"] === "string" && params["threadId"] !== activeThreadId) return;
        const eventTurnId = isRecord(params["turn"]) ? params["turn"]["id"] : params["turnId"];
        if (activeTurnId && typeof eventTurnId === "string" && eventTurnId !== activeTurnId) return;

        if (run.compact && method === "turn/started" && typeof eventTurnId === "string") activeTurnId = eventTurnId;
        if (method === "thread/tokenUsage/updated" && activeThreadId && params.threadId === activeThreadId) {
          const usage = codexUsage(params.tokenUsage);
          if (usage) this.recordUsage(state, run, usage);
          return;
        }
        if (
          (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") &&
          typeof params["delta"] === "string"
        ) {
          commitCodexNativeId();
          const itemId = typeof params["itemId"] === "string" ? params["itemId"] : undefined;
          this.upsertThought(state, assistantMessage, run.turnId, {
            id: resolveCodexThoughtId(itemId),
            delta: params["delta"],
          });
          return;
        }
        if (method === "turn/plan/updated") {
          const entries = extractPlanEntries(params["plan"] ?? params["entries"]);
          if (entries) this.updatePlan(state, assistantMessage, run.turnId, entries);
          return;
        }
        if (method === "item/agentMessage/delta" && typeof params["delta"] === "string") {
          finishCodexThoughts();
          commitCodexNativeId();
          const needsBreak = sawToolSinceLastText && assistantMessage.text.trim().length > 0;
          sawToolSinceLastText = false;
          this.appendDelta(
            state,
            assistantMessage,
            run.turnId,
            needsBreak ? `\n\n${params["delta"]}` : params["delta"],
          );
          return;
        }

        if (method === "item/started" || method === "item/completed") {
          const item = isRecord(params["item"]) ? params["item"] : null;
          if (!item || typeof item["type"] !== "string") return;
          if (item["type"] === "userMessage" || (item["type"] === "agentMessage" && method === "item/completed")) {
            this.closeTextBlock(state, assistantMessage, run);
          }
          if (item["type"] === "agentMessage") {
            if (method === "item/started") run.streamingBlock = true;
            run.finalReply = method === "item/completed" && item["phase"] === "final_answer" &&
              typeof item["text"] === "string" ? item["text"] : undefined;
          }
          if (item.type === "contextCompaction" && method === "item/completed") {
            run.compacted = true;
            if (!run.compact) this.recordUsage(state, run, undefined);
          }
          if (item["type"] === "reasoning") {
            const rawId = typeof item["id"] === "string" ? item["id"] : undefined;
            const summaryParts = Array.isArray(item["summary"])
              ? item["summary"]
                  .map((s) => (typeof s === "string" ? s : isRecord(s) && typeof s["text"] === "string" ? s["text"] : ""))
                  .filter(Boolean)
                  .join("\n")
              : typeof item["text"] === "string"
                ? item["text"]
                : "";
            if (summaryParts || method === "item/completed") {
              const id = resolveCodexThoughtId(rawId);
              this.upsertThought(state, assistantMessage, run.turnId, {
                id,
                ...(summaryParts ? { text: summaryParts } : {}),
                done: method === "item/completed",
              });
              if (method === "item/completed" && !rawId?.trim()) {
                activeFallbackThoughtId = null;
              }
            }
            return;
          }
          if (item["type"] === "plan") {
            const entries = extractPlanEntries(item["entries"] ?? item["steps"] ?? item["plan"]);
            if (entries) this.updatePlan(state, assistantMessage, run.turnId, entries);
            return;
          }
          // The answer to a steered message starts a paragraph of its own.
          if (steered && item["type"] === "userMessage") sawToolSinceLastText = true;
          if (!CODEX_TOOL_ITEM_TYPES.has(item["type"])) return;

          if (method === "item/started") finishCodexThoughts();
          commitCodexNativeId();
          const rawId = typeof item["id"] === "string" ? item["id"] : `codex-${randomUUID()}`;
          const id = resolveCodexToolId(rawId);
          if (method === "item/started") {
            startedItemsById.set(rawId, item);
            sawToolSinceLastText = true;
          }

          const info = summarizeInput(item);
          const itemStatus = typeof item["status"] === "string" ? item["status"].toLowerCase() : "";
          const exitCode = typeof item["exitCode"] === "number" ? item["exitCode"] : null;
          const failed =
            method === "item/completed" &&
            (itemStatus === "failed" ||
              itemStatus === "declined" ||
              itemStatus === "cancelled" ||
              itemStatus === "error" ||
              (exitCode !== null && exitCode !== 0));

          this.upsertToolCall(state, assistantMessage, run.turnId, {
            id,
            name: item["type"],
            ...(typeof item["server"] === "string" && item["server"] ? { mcpServer: item["server"] } : {}),
            ...(typeof item["tool"] === "string" && item["tool"] ? { mcpTool: item["tool"] } : {}),
            status: method === "item/completed" ? (failed ? "error" : "done") : "running",
            summary: info.summary,
            input: info.formatted,
            output:
              typeof item["aggregatedOutput"] === "string"
                ? truncateText(item["aggregatedOutput"])
                : item["result"] !== undefined
                  ? truncateText(
                      typeof item["result"] === "string"
                        ? item["result"]
                        : JSON.stringify(item["result"]),
                    )
                  : undefined,
          });
          return;
        }

        if (method === "turn/completed") {
          endSteering();
          const turn = isRecord(params["turn"]) ? params["turn"] : {};
          if (turn["status"] === "failed" || (run.compact && turn["status"] === "interrupted" && !run.cancelled)) {
            const errObj = isRecord(turn["error"]) ? turn["error"] : null;
            rejectTurnDone(extractCodexFailure(errObj, "Codex turn failed"));
          } else {
            resolveTurnDone();
          }
        }
      },
      (oversizedErr) => {
        closedError = oversizedErr;
        for (const p of pendingRpc.values()) p.reject(oversizedErr);
        pendingRpc.clear();
        rejectTurnDone(oversizedErr);
        void terminateProcessGroup(child, 200);
      },
    );

    const failProcess = (err: Error, normalExit = false) => {
      if (!closedError) closedError = err;
      for (const p of pendingRpc.values()) p.reject(err);
      pendingRpc.clear();
      if (run.cancelled || normalExit) resolveTurnDone();
      else rejectTurnDone(err);
    };

    child.once("error", (err) => failProcess(err));
    child.once("close", (code) =>
      failProcess(
        extractCodexFailure(null, stderr.trim() || `Codex exited with status ${code ?? "unknown"}`, {
          exitCode: code,
        }),
        code === 0,
      ),
    );
    child.once("exit", (code) => {
      const drain = setTimeout(() => {
        failProcess(
          extractCodexFailure(
            null,
            stderr.trim() || `Codex exited with status ${code ?? "unknown"}`,
            { exitCode: code },
          ),
          code === 0,
        );
      }, EXIT_DRAIN_MS);
      drain.unref();
    });

    try {
      await sendRpc("initialize", {
        clientInfo: { name: "gomsoon", version: "0.1.0" },
        // Granular approvalPolicy and writable workspace roots both require experimentalApi.
        capabilities: { experimentalApi: true },
      });
      writeNdjson(child, { method: "initialized", params: {} });

      // Verified against codex 0.180.0 app-server JSON schema:
      // AskForApproval accepts "untrusted" | "on-request" | { granular: ... } | "never".
      // Use granular mcp_elicitations in auto/full so Google Helper forms still reach Gomsoon.
      // Use "untrusted" in ask mode so untrusted commands/writes prompt instead of silently running in workspace-write.
      const forceHostCallback = input.mode !== "plan" && this.shouldForceHostPermissionCallback();
      const approvalPolicy: CodexApprovalPolicy = forceHostCallback
        ? "untrusted"
        : input.mode === "auto" || input.mode === "full"
          ? CODEX_ELICITATION_ONLY_APPROVAL
          : input.mode === "ask"
            ? "untrusted"
            : "on-request";
      const approvalsReviewer =
        !forceHostCallback && effectiveSandbox !== "workspace-write" && input.mode === "review"
          ? "auto_review"
          : "user";
      // When Gomsoon's outer macOS Seatbelt profile wraps Codex, disable Codex's inner
      // Seatbelt (`danger-full-access`) so macOS does not fail nested `sandbox_apply` (exit 71).
      // Plan mode is enforced read-only by the outer Seatbelt profile (`readOnly: true`).
      // Note: outbound network remains open for the Codex API client itself (same as Claude/Gemini/Antigravity),
      // while daemon loopback API, Unix sockets, signals, and host preferences remain kernel-blocked.
      const sandbox =
        effectiveSandbox === "workspace-write" || input.mode === "full"
          ? "danger-full-access"
          : input.mode === "plan"
            ? "read-only"
            : "workspace-write";
      // Prevent thread/start or thread/resume from silently marking an untrusted repo as trusted
      // in ~/.codex/config.toml or executing repo-local .codex/config.toml MCP servers.
      const untrustedConfig = await buildCodexUntrustedConfig(state.cwd, env);
      if (!input.model && !state.nativeId && this.contextDefaults.size) {
        // An implicit model is normally only known after thread/start has accepted its config.
        const resolved = await Promise.race([
          sendRpc("config/read", {}).catch(() => undefined),
          new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 1000).unref()),
        ]);
        if (isRecord(resolved) && isRecord(resolved.config) && typeof resolved.config.model === "string") {
          run.contextLimit = this.contextDefaults.get(this.contextKey(state, resolved.config.model))?.limit ?? null;
        }
      }
      const threadConfig = {
        ...untrustedConfig,
        ...codexThreadConfig(run.agentTools),
        ...(run.contextLimit ? { model_auto_compact_token_limit: run.contextLimit } : {}),
        // The user's own config.toml can open the sandbox or the web; only full access may.
        ...(input.mode === "full"
          ? {}
          : {
              sandbox_workspace_write: CODEX_CLOSED_WORKSPACE,
              web_search: await codexWebSearchSetting(env),
            }),
      };
      const configParam = Object.keys(threadConfig).length > 0 ? { config: threadConfig } : {};
      const accessParams = {
        serviceTier: input.speed ?? "default",
        approvalPolicy,
        sandbox,
        // A thread keeps the writable folders of earlier turns unless they are named again.
        ...(input.mode === "full" ? {} : { runtimeWorkspaceRoots: [state.cwd] }),
        // The person approves, unless the chat is in the mode where Codex's own reviewer does.
        approvalsReviewer,
      };

      let threadRes: unknown;
      if (!execOpts.skipNativeResume && state.nativeId) {
        threadRes = await sendRpc("thread/resume", {
          // We already have the transcript. Replaying media here can exceed the stdout line limit.
          excludeTurns: true,
          threadId: state.nativeId,
          cwd: state.cwd,
          ...(input.model ? { model: input.model } : {}),
          ...configParam,
          ...accessParams,
        });
      } else {
        threadRes = await sendRpc("thread/start", {
          cwd: state.cwd,
          ...(input.model ? { model: input.model } : {}),
          ...configParam,
          ...accessParams,
        });
      }

      const reportedSpeed = isRecord(threadRes) ? threadRes.serviceTier : undefined;
      if (input.speed ? reportedSpeed !== input.speed : reportedSpeed != null && reportedSpeed !== "default") {
        throw new Error("Codex did not confirm the selected speed. Choose Standard or refresh the model list.");
      }
      if (state.pendingDirectoryChange && isRecord(threadRes) && directoryMismatch(threadRes["cwd"], state.cwd)) {
        throw new Error("Codex opened a different working directory");
      }
      if (
        effectiveSandbox !== "workspace-write"
        && input.mode !== "full"
        && isRecord(threadRes)
        && (await opensSandbox(threadRes["sandbox"], state.cwd, input.mode))
      ) {
        throw new Error(
          "Codex did not close its sandbox for this chat, so the message was not sent. Update Codex and try again.",
        );
      }
      const { approvalPolicy: policy, approvalsReviewer: reviewer } = isRecord(threadRes) ? threadRes : {};
      if (
        (policy !== undefined && !codexApprovalPolicyMatches(policy, approvalPolicy)) ||
        (typeof reviewer === "string" && reviewer !== approvalsReviewer)
      ) {
        throw new Error(
          "Codex did not use the permission this chat is set to, so the message was not sent. Choose another permission and send it again.",
        );
      }

      const threadObj =
        isRecord(threadRes) && isRecord(threadRes["thread"]) ? threadRes["thread"] : null;
      if (threadObj && typeof threadObj["id"] === "string") {
        activeThreadId = threadObj["id"];
      } else {
        activeThreadId = !execOpts.skipNativeResume ? (state.nativeId ?? undefined) : undefined;
      }

      if (!activeThreadId) {
        throw new Error("Codex did not return a thread id");
      }
      if (!input.model) this.keepThreadSettings(state, run, input, threadRes);

      if (run.compact) {
        if (activeThreadId !== state.nativeId) throw new Error("Codex did not resume the selected thread.");
        await sendRpc("thread/compact/start", { threadId: activeThreadId });
        await turnDone;
        return;
      }
      await sendRpc("turn/start", {
        serviceTier: input.speed ?? "default",
        threadId: activeThreadId,
        clientUserMessageId: userMessageId,
        input: codexInput(execOpts.promptOverride ?? input.prompt, run.attachments?.images ?? []),
        ...(input.reasoningEffort ? { effort: input.reasoningEffort } : {}),
      });
      if (activeTurnId) {
        // The turn may have ended in the same read as this answer.
        if (!turnOver && !closedError && !run.cancelled) run.steer = steer;
      }

      await turnDone;
      commitCodexNativeId();
    } finally {
      finishCodexThoughts();
      endSteering();
      // Codex may still be answering a steer sent just before the turn ended.
      if (steering.size > 0 && !run.cancelled && !closedError) {
        await Promise.race([Promise.all(steering), new Promise((r) => setTimeout(r, CODEX_STEER_ANSWER_MS))]);
      }
      await terminateProcessGroup(child, 300);
      if (run.child === child) {
        run.child = undefined;
        run.cancelHook = undefined;
      }
    }
  }

  /** Saves the model and effort a Codex thread started with, which it keeps on every resume. */
  private keepThreadSettings(
    state: ChatSessionState,
    run: ActiveTurnRun,
    input: { reasoningEffort?: string },
    thread: unknown,
  ): void {
    if (!isRecord(thread) || typeof thread["model"] !== "string") return;
    const effort = typeof thread["reasoningEffort"] === "string" ? thread["reasoningEffort"] : undefined;
    run.threadSettings = { model: thread["model"], reasoningEffort: effort };
    // A choice saved while this turn was starting wins.
    if (state.model) return;
    state.model = thread["model"];
    run.contextKey = this.contextKey(state);
    state.contextLimit = this.contextDefaults.get(run.contextKey)?.limit ?? null;
    state.reasoningEffort ??= input.reasoningEffort ?? effort;
    this.bumpRevision(state);
    this.emit({ type: "chat_session_updated", session: cloneState(state) });
  }

  private async runCodexExecJsonTurn(
    binaryPath: string,
    prefixArgs: string[],
    env: Record<string, string>,
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    run: ActiveTurnRun,
    input: TurnInput,
    execOpts: ProviderTurnExecutionOptions,
  ): Promise<void> {
    if (this.shouldForceHostPermissionCallback()) {
      throw new Error(
        "Host permission rules require interactive approval; codex exec fallback cannot enforce deny/ask rules.",
      );
    }
    const args = [...prefixArgs];
    if (!args.includes("--json")) {
      args.push("--json");
    }
    if (input.model && !args.includes("--model") && !args.includes("-m")) {
      args.push("--model", input.model);
    }
    const untrustedConfig = await buildCodexUntrustedConfig(state.cwd, env);
    if (untrustedConfig && isRecord(untrustedConfig["projects"])) {
      for (const projectPath of Object.keys(untrustedConfig["projects"])) {
        args.push("-c", `projects.${JSON.stringify(projectPath)}.trust_level="untrusted"`);
      }
    }
    const asks = input.mode !== "auto" && input.mode !== "full";
    // Snapshot sandbox policy once so CLI flags and spawn always agree.
    const effectiveSandbox = this.effectiveSandboxMode(state);
    const outerSandbox = effectiveSandbox === "workspace-write";
    if (outerSandbox) {
      // Gomsoon's outer macOS Seatbelt profile wraps the entire `codex exec` process tree
      // (with `readOnly: true` for non-auto/non-full modes); disable Codex's inner sandbox
      // so macOS does not fail nested `sandbox_apply` (exit 71).
      if (!args.includes("--sandbox") && !args.includes("-s")) {
        args.push("--sandbox", "danger-full-access", "-c", 'approval_policy="never"');
      }
    } else if (asks && !args.includes("--sandbox") && !args.includes("-s")) {
      // `codex exec` is non-interactive, so enforce a read-only sandbox in every mode that may ask,
      // and ask for nothing that Codex's own reviewer could allow.
      args.push("--sandbox", "read-only", "-c", 'approval_policy="never"');
    } else if (!args.includes("--sandbox") && !args.includes("-s")) {
      const sandbox = input.mode === "full" ? "danger-full-access" : "workspace-write";
      args.push("--sandbox", sandbox, "-c", 'approval_policy="never"');
    }
    if (input.mode !== "full") {
      // The user's own config.toml can open the sandbox; only full access may.
      for (const [key, value] of Object.entries(CODEX_CLOSED_WORKSPACE)) {
        args.push("-c", `sandbox_workspace_write.${key}=${JSON.stringify(value)}`);
      }
      args.push("-c", `web_search=${JSON.stringify(await codexWebSearchSetting(env))}`);
    }
    args.push("-c", `service_tier=${JSON.stringify(input.speed ?? "default")}`);
    if (input.reasoningEffort) {
      args.push("-c", `model_reasoning_effort=${JSON.stringify(input.reasoningEffort)}`);
    }
    if (
      !execOpts.skipNativeResume &&
      isValidNativeSessionId(state.nativeId) &&
      !args.includes("resume")
    ) {
      args.push("resume", state.nativeId);
    }
    args.push(...codexExecArgs(run.agentTools));
    // Pass prompt via stdin ("-") so large handoffs never leak into process argv or trigger flag injection.
    args.push(...imageArgs(run.attachments?.images ?? []), "-");

    if (this.disposed || run.cancelled) return;
    const child = this.spawnProviderProcess(
      state,
      binaryPath,
      args,
      withConfirmEnv(withSessionEnv(withToolToken(env, run.agentTools), state), null),
      { sandboxMode: effectiveSandbox, readOnly: asks },
    );
    registerTrackedChildGroup(child);
    run.child = child;
    run.cancelHook = () => {
      signalProcessGroupOrChild(child, "SIGTERM");
    };

    child.stdin.on("error", () => undefined);
    try {
      child.stdin.end(`${execOpts.promptOverride ?? input.prompt}\n`);
    } catch {
      // ignore
    }

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = appendRollingTail(stderr, chunk, 16_384);
    });

    const attemptToolNonce = randomUUID().slice(0, 8);
    const attemptToolIdMap = new Map<string, string>();
    const resolveExecToolId = (rawId: string): string => {
      const mapped = attemptToolIdMap.get(rawId);
      if (mapped) return mapped;
      const collides = assistantMessage.toolCalls.some((t) => t.id === rawId);
      const next = collides ? `${rawId}#${attemptToolNonce}` : rawId;
      attemptToolIdMap.set(rawId, next);
      return next;
    };
    const attemptExecThoughtIdMap = new Map<string, string>();
    let execThoughtSeq = assistantMessage.thoughts?.length ?? 0;
    let activeFallbackExecThoughtId: string | null = null;
    const resolveExecThoughtId = (rawId?: string): string => {
      if (rawId?.trim()) {
        const key = `codex-${rawId.trim()}`;
        const mapped = attemptExecThoughtIdMap.get(key);
        if (mapped) return mapped;
        const collides = assistantMessage.thoughts?.some((t) => t.id === key);
        const next = collides ? `${key}#${attemptToolNonce}` : key;
        attemptExecThoughtIdMap.set(key, next);
        return next;
      }
      if (!activeFallbackExecThoughtId) {
        activeFallbackExecThoughtId = `codex-exec-reason-${++execThoughtSeq}#${attemptToolNonce}`;
      }
      return activeFallbackExecThoughtId;
    };
    const finishExecThoughts = (): void => {
      activeFallbackExecThoughtId = null;
      for (const thought of assistantMessage.thoughts ?? []) {
        if (!thought.done) {
          this.upsertThought(state, assistantMessage, run.turnId, { id: thought.id, done: true });
        }
      }
    };
    let candidateThreadId: string | null = null;
    let execNativePersisted = false;
    const commitExecNativeId = () => {
      if (!run.cancelled && !execNativePersisted && candidateThreadId) {
        this.persistNativeId(state, candidateThreadId, execOpts.accountId);
        execNativePersisted = true;
      }
    };

    let structuredError: ProviderTurnFailure | null = null;
    let sawTurnCompleted = false;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finishOk = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      attachNdjsonReader(
        child,
        (msg) => {
          if (msg["type"] === "thread.started" && typeof msg["thread_id"] === "string") {
            candidateThreadId = msg["thread_id"];
            return;
          }
          if (msg["type"] === "turn.completed") {
            sawTurnCompleted = true;
            structuredError = null;
            return;
          }
          if (msg["type"] === "error" || msg["type"] === "turn.failed") {
            const errObj = isRecord(msg["error"]) ? msg["error"] : msg;
            const errMsg =
              typeof errObj["message"] === "string" ? errObj["message"] : "Codex exec failed";
            const candidate = new ProviderTurnFailure({
              provider: "codex",
              message: errMsg,
              stderr: stderr.trim() || undefined,
              codex: {
                codexErrorInfo: errObj["codexErrorInfo"],
                resetsAt: readResetsAt(errObj),
                execEventType: msg["type"],
              },
            });
            // Preserve earlier specific quota/auth error if a trailing turn.failed only carries generic text.
            if (structuredError) {
              const prevKind = classifyProviderError({
                ...structuredError.signal,
                provider: "codex",
              }).kind;
              const nextKind = classifyProviderError({
                ...candidate.signal,
                provider: "codex",
              }).kind;
              if (
                (prevKind === "quota_exhausted" || prevKind === "auth_expired") &&
                nextKind !== "quota_exhausted" &&
                nextKind !== "auth_expired"
              ) {
                return;
              }
            }
            structuredError = candidate;
            return;
          }
          if (
            (msg["type"] === "item.started" || msg["type"] === "item.completed") &&
            isRecord(msg["item"])
          ) {
            const item = msg["item"];
            const itemType = typeof item["type"] === "string" ? item["type"] : "";
            if (
              itemType === "reasoning" &&
              (typeof item["text"] === "string" && item["text"].trim() || msg["type"] === "item.completed")
            ) {
              commitExecNativeId();
              const rawId = typeof item["id"] === "string" ? item["id"] : undefined;
              const id = resolveExecThoughtId(rawId);
              const text = typeof item["text"] === "string" && item["text"].trim() ? item["text"] : undefined;
              this.upsertThought(state, assistantMessage, run.turnId, {
                id,
                ...(text ? { text } : {}),
                done: msg["type"] === "item.completed",
              });
              if (msg["type"] === "item.completed" && !rawId?.trim()) {
                activeFallbackExecThoughtId = null;
              }
            } else if (
              msg["type"] === "item.completed" &&
              itemType === "agent_message" &&
              typeof item["text"] === "string"
            ) {
              finishExecThoughts();
              commitExecNativeId();
              this.appendDelta(state, assistantMessage, run.turnId, item["text"]);
            } else if (
              itemType === "command_execution" ||
              itemType === "file_change" ||
              itemType === "mcp_tool_call"
            ) {
              if (msg["type"] === "item.started") finishExecThoughts();
              commitExecNativeId();
              const rawId =
                typeof item["id"] === "string" ? item["id"] : `codex-exec-${randomUUID()}`;
              const id = resolveExecToolId(rawId);
              const info = summarizeInput(item);
              const itemStatus = typeof item["status"] === "string" ? item["status"].toLowerCase() : "";
              const exitCode = typeof item["exit_code"] === "number" ? item["exit_code"] : null;
              const failed =
                msg["type"] === "item.completed" &&
                (itemStatus === "failed" ||
                  itemStatus === "error" ||
                  (exitCode !== null && exitCode !== 0));
              this.upsertToolCall(state, assistantMessage, run.turnId, {
                id,
                name: itemType,
                ...(typeof item["server"] === "string" && item["server"] ? { mcpServer: item["server"] } : {}),
                ...(typeof item["tool"] === "string" && item["tool"] ? { mcpTool: item["tool"] } : {}),
                status: msg["type"] === "item.completed" ? (failed ? "error" : "done") : "running",
                summary: info.summary,
                input: info.formatted,
                output:
                  typeof item["aggregated_output"] === "string"
                    ? truncateText(item["aggregated_output"])
                    : item["result"] !== undefined
                      ? truncateText(
                          typeof item["result"] === "string"
                            ? item["result"]
                            : JSON.stringify(item["result"]),
                        )
                      : undefined,
              });
            }
          }
        },
        (oversizedErr) => {
          finishErr(oversizedErr);
          void terminateProcessGroup(child, 200);
        },
      );

      const handleDone = (code: number | null) => {
        if (run.cancelled) {
          finishOk();
          return;
        }
        if (structuredError && !(sawTurnCompleted && code === 0)) {
          finishErr(structuredError);
          return;
        }
        if (code !== 0) {
          finishErr(
            new ProviderTurnFailure({
              provider: "codex",
              message: stderr.trim() || `Codex exec exited with status ${code ?? "unknown"}`,
              stderr: stderr.trim() || undefined,
              exitCode: code,
              codex: { execEventType: "error" },
            }),
          );
          return;
        }
        commitExecNativeId();
        finishOk();
      };

      child.once("error", (err) => finishErr(err));
      child.once("close", (code) => handleDone(code));
      child.once("exit", (code) => {
        const drain = setTimeout(() => handleDone(code), EXIT_DRAIN_MS);
        drain.unref();
      });
    }).finally(async () => {
      finishExecThoughts();
      await terminateProcessGroup(child, 300);
      if (run.child === child) {
        run.child = undefined;
        run.cancelHook = undefined;
      }
    });
  }

  private async runAcpTurn(
    provider: ChatSessionProvider,
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    run: ActiveTurnRun,
    input: TurnInput,
    execOpts: ProviderTurnExecutionOptions = {},
  ): Promise<void> {
    if (provider !== state.provider) throw new ChatProviderUnavailableError(provider);
    this.requireProvider(provider, input.mode, state);
    this.checkCommand(state, provider);
    let binaryPath: string;
    let args: string[];
    let env: Record<string, string>;
    let modeId: string;
    let model = input.model;
    let initialPromptPrefix: string | undefined;
    let hoplite = false;
    let omp = false;
    if (provider === "gemini" || provider === "antigravity") {
      const launch = await this.resolveBinaryForProvider(provider, execOpts.accountOverride);
      if (this.disposed || run.cancelled) return;
      run.onFirstLaunch?.({ ...launch, model });
      ({ binaryPath, env } = launch);
      const { prefixArgs } = launch;
      const forceHostCallback = input.mode !== "plan" && this.shouldForceHostPermissionCallback();
      modeId = forceHostCallback ? ACP_MODES[provider].ask : ACP_MODES[provider][input.mode];
      if (provider === "antigravity") {
        args = [...prefixArgs, ...agyAcpArgs(execOpts.accountOverride)];
        if (execOpts.accountOverride?.kind === "isolated") {
          const host = createProviderEnv(provider, this.options.getConfig(), { baseEnv: this.options.baseEnv });
          env = agyTurnEnv(env, execOpts.accountOverride, host["HOME"]);
        }
        if (run.contextLimit) env = { ...env, AGY_CLI_AUTO_COMPACT_OVERRIDE: String(run.contextLimit) };
        if (input.mode === "auto" && !forceHostCallback) args.push("--dangerously-skip-permissions");
      } else {
        const hasAcp = prefixArgs.some((a) => a === "--acp" || a === "--experimental-acp");
        args = hasAcp ? [...prefixArgs] : [...prefixArgs, "--acp"];
        args.push(...directoryArgs("--include-directories", run.attachments?.directory));
      }
    } else {
      // A registered adapter supplies the complete ACP command, including any required flags.
      const effectiveAdapterMode =
        input.mode !== "plan" && this.shouldForceHostPermissionCallback() ? "ask" : input.mode;
      const launch = this.options.providerRegistry?.buildLaunchSpec(provider, {
        baseEnv: this.options.baseEnv,
        model,
        modeId: effectiveAdapterMode,
        reasoningEffort: input.reasoningEffort,
      });
      if (!launch || launch.provider !== provider) throw new ChatProviderUnavailableError(provider);
      if (this.disposed || run.cancelled) return;
      const pi = launch.protocolParams?.transport === "pi-rpc" && provider === "pi";
      if (pi || (launch.protocolParams?.transport === "msp" && provider === "muse")) {
        const runNative = pi ? runPiTurn : runMuseTurn;
        const images = pi && run.attachments?.images.length
          ? await imageBlocks(run.attachments.images)
          : undefined;
        const cwd = this.launchDirectory(state);
        const prepared = prepareSandboxedSpawn({
          sandboxMode: this.effectiveSandboxMode(state),
          workspaceDir: cwd,
          command: launch.command,
          args: launch.args,
          env: withConfirmEnv(withSessionEnv(withToolToken(launch.env, null), state), null),
          blockedLocalPorts: this.options.getBlockedLocalPorts?.(),
          ...this.options.sandboxOptions,
        });
        const nativeEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(prepared.env)) {
          if (v !== undefined) nativeEnv[k] = v;
        }
        try {
        const turn = runNative({ ...launch, command: prepared.command, args: prepared.args, env: nativeEnv }, {
          ...(images ? { images } : {}),
          compact: run.compact ? () => { run.compacted = true; } : undefined,
          usage: (used, size) => {
            const usage = acpUsage({ used, size }, false, true);
            if (usage) this.recordUsage(state, run, usage);
          },
          cwd, prompt: input.prompt, nativeId: state.nativeId ?? undefined,
          signal: run.abortController.signal, timeoutMs: this.options.getConfig().catalogRefreshTimeoutMs,
          interruptGraceMs: INTERRUPT_GRACE_MS,
          opened: id => this.persistNativeId(state, id),
          append: text => this.appendDelta(state, assistantMessage, run.turnId, text),
          tool: tool => this.upsertToolCall(state, assistantMessage, run.turnId, tool),
          approve: async (toolName, rawInput, requirement) => {
            let args: unknown = rawInput;
            try { args = JSON.parse(rawInput); } catch { /* MSP allows non-JSON arguments. */ }
            const info = summarizeInput(args, { allowProse: false });
            const decision = await this.requestPermissionFromUser(state, run.turnId, input.mode, {
              toolName, summary: info.summary || toolName, command: info.command, filePath: info.filePath,
              input: info.formatted, rawInput: { rawInput, requirement },
            });
            return decision === "allow_once" || decision === "allow_session";
          },
        });
        // The SDK owns the process. Its finalizer must finish before daemon shutdown returns.
        run.cancelHook = () => turn.catch(() => undefined);
        try {
          return await turn;
        } finally {
          run.cancelHook = undefined;
        }
        } finally {
          prepared.cleanup();
        }
      }
      ({ command: binaryPath, args, env } = launch);
      omp = launch.protocolParams?.transport === OMP_ID;
      hoplite = launch.protocolParams?.transport === HOPLITE_TRANSPORT;
      const resolvedBinary = provider === FX_ID
        ? await findFxAgent(binaryPath, args, env, run.abortController.signal)
        : await resolveExecutablePath(binaryPath, env);
      if (this.disposed || run.cancelled) return;
      if (!resolvedBinary && provider === MISTRAL_VIBE_ID) {
        throw new Error(MISTRAL_VIBE_INSTALL_HINT);
      }
      if (!resolvedBinary && omp) throw new Error(OMP_INSTALL);
      if (!resolvedBinary && hoplite) throw new Error(HOPLITE_INSTALL_HINT);
      if (!resolvedBinary && provider === OPENCODE_ID) throw new Error(OPENCODE_MISSING_MESSAGE);
      binaryPath = resolvedBinary ?? binaryPath;
      modeId = launch.modeId ?? input.mode;
      model = launch.model ?? model;
      if (launch.systemPromptDelivery === "prepend_first_prompt") initialPromptPrefix = launch.composedSystemPrompt;
    }
    const label = omp ? "Oh My Pi" :
      provider === "gemini"
        ? "Gemini"
        : provider === "antigravity"
          ? "Antigravity"
          : provider === MISTRAL_VIBE_ID
            ? MISTRAL_VIBE_NAME
            : provider === COPILOT_PROVIDER_ID
              ? "GitHub Copilot"
              : hoplite
                ? HOPLITE_NAME
                : provider === OPENCODE_ID
                  ? OPENCODE_NAME
                  : provider;
    // Other agents keep their ID in protocol errors. A catalog entry's ID says nothing to a person.
    const errorName = hoplite || omp ? label : provider;

    let confirmSlot: ConfirmTurnBinding | null = null;
    if (provider === "antigravity") {
      const confirmServer = await this.ensureConfirmSocket();
      if (this.disposed || run.cancelled) return;
      confirmSlot = confirmServer?.bindTurn(state.sessionId, run.turnId) ?? null;
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawnProviderProcess(
        state,
        binaryPath,
        args,
        {
          ...withConfirmEnv(withSessionEnv(withToolToken(env, null), state), confirmSlot),
          ...(hoplite ? {} : { NO_BROWSER: "true" }),
        },
        confirmSlot ? { allowedUnixSocketPaths: [confirmSlot.socketPath] } : undefined,
      );
    } catch (spawnErr) {
      confirmSlot?.close();
      throw spawnErr;
    }
    registerTrackedChildGroup(child);
    run.child = child;

    const sensitive = this.options.providerRegistry?.customSecrets(provider) ?? [];
    const clean = (text: string) => sensitive.reduce((out, secret) =>
      out.replaceAll(secret, "[REDACTED]"), text);
    const preview = (data: unknown): unknown => {
      if (!sensitive.length || data == null) return data;
      return JSON.parse(JSON.stringify(data, (_key, value) =>
        typeof value === "string" ? clean(value) : value));
    };
    let stderr = "";
    let hopliteStderr = "";
    child.stderr.setEncoding("utf8");
    if (hoplite && !sensitive.length) {
      child.stderr.on("data", (chunk: string) => { hopliteStderr = appendRollingTail(hopliteStderr, chunk, 16_384); });
    }
    if (hoplite) {
      child.stderr.on("data", watchHopliteSignIn(() => failProcess(new Error(HOPLITE_SIGN_IN_HINT))));
    }
    child.stderr.on("data", (chunk: string) => {
      if (!isBuiltinProvider(provider) && provider !== MISTRAL_VIBE_ID && provider !== COPILOT_PROVIDER_ID && provider !== FX_ID && provider !== OPENCODE_ID) return;
      stderr = appendRollingTail(stderr, chunk, 16_384);
    });
    child.stdin.on("error", () => undefined);

    let nextId = 1;
    let closedError: Error | null = null;
    let loadingHistory = false;
    let recoveredPrompt: string | undefined;
    let sawToolSinceLastText = false;
    let activeAcpThoughtId: string | null = null;
    const finishAcpThought = () => {
      if (!activeAcpThoughtId) return;
      this.upsertThought(state, assistantMessage, run.turnId, {
        id: activeAcpThoughtId,
        done: true,
      });
      activeAcpThoughtId = null;
    };
    const appendText = (text: string) => {
      const needsBreak = sawToolSinceLastText && assistantMessage.text.trim().length > 0;
      sawToolSinceLastText = false;
      this.appendDelta(state, assistantMessage, run.turnId, needsBreak ? `\n\n${text}` : text);
    };
    // Hold only the suffix that could still complete a configured value in the next delta.
    let heldText = "";
    const streamText = (text: string) => {
      const combined = clean(heldText + text);
      let keep = 0;
      for (const secret of sensitive) {
        for (let n = Math.min(secret.length - 1, combined.length); n > keep; n--) {
          if (combined.endsWith(secret.slice(0, n))) { keep = n; break; }
        }
      }
      heldText = combined.slice(combined.length - keep);
      if (combined.length > keep) appendText(combined.slice(0, combined.length - keep));
    };
    let geminiStreamJsonError: string | undefined;
    const pendingRpc = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    let acpSessionId: string | undefined;
    let modelOption: string | undefined;
    // Without them, a server of the same name is the user's own.
    let hasAgentTools = false;
    const earlyContext = new Map<string, Record<string, unknown>[]>();
    let acpCompact = false;
    let nativeOpenCodeCompact = false;
    let effortConfig: unknown;
    let acpAdjustable = false;
    let latestUsage: ChatSessionState["contextUsage"];
    let openCodeCommands: Set<string> | undefined;
    const contextUpdate = (update: Record<string, unknown>) => {
      if (update.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
        if (provider === OPENCODE_ID) {
          openCodeCommands = new Set(update.availableCommands.flatMap((c) =>
            isRecord(c) && typeof c.name === "string" ? [c.name] : []));
        }
        const command = provider === "gemini" ? "compress" : "compact";
        // OpenCode 1 lists user commands only. A user-defined /compact shadows the built-in.
        const nativeCommand = omp || provider === "gemini" || provider === "antigravity" ||
          provider === COPILOT_PROVIDER_ID || provider === MISTRAL_VIBE_ID || provider === FX_ID;
        acpCompact = hoplite || (provider === OPENCODE_ID
          ? nativeOpenCodeCompact || !openCodeCommands?.has("compact")
          : nativeCommand && update.availableCommands.some(c => isRecord(c) && c.name === command));
        if (latestUsage && latestUsage.compact !== acpCompact) {
          latestUsage = { ...latestUsage, compact: acpCompact };
          this.recordUsage(state, run, latestUsage);
        }
      } else if (update.sessionUpdate === "usage_update") {
        const usage = acpUsage(update, acpAdjustable, acpCompact);
        if (usage) {
          latestUsage = usage;
          this.recordUsage(state, run, usage);
        }
      }
    };
    let acpNativePersisted = false;
    const commitAcpNativeId = () => {
      if (!run.cancelled && !acpNativePersisted && acpSessionId && clean(acpSessionId) === acpSessionId) {
        state.acpModelOption = modelOption && clean(modelOption) === modelOption ? modelOption : undefined;
        this.persistNativeId(state, acpSessionId, execOpts.accountId);
        acpNativePersisted = true;
      }
    };

    const parseGeminiStderrJson = (): {
      code?: number;
      status?: string;
      rawError?: Record<string, unknown>;
    } => {
      const trimmed = stderr.trim();
      if (!trimmed) return {};
      const inspectParsed = (
        parsed: unknown,
      ): { code?: number; status?: string; rawError?: Record<string, unknown> } | null => {
        if (Array.isArray(parsed)) {
          let last: { code?: number; status?: string; rawError?: Record<string, unknown> } | null =
            null;
          for (const item of parsed) {
            const found = inspectParsed(item);
            if (found) last = found;
          }
          return last;
        }
        if (isRecord(parsed) && isRecord(parsed["error"])) {
          const e = parsed["error"];
          const code = typeof e["code"] === "number" ? e["code"] : undefined;
          const status = typeof e["status"] === "string" ? e["status"] : undefined;
          if (code !== undefined || status !== undefined) {
            return { code, status, rawError: e };
          }
        }
        return null;
      };
      let lastFound: { code?: number; status?: string; rawError?: Record<string, unknown> } = {};
      for (const candidate of extractBalancedJsonObjects(trimmed)) {
        const found = inspectParsed(candidate);
        if (found) lastFound = found;
      }
      return lastFound;
    };

    const buildAcpFailure = (
      message: string,
      opts?: { acpErrorCode?: number; acpErrorData?: unknown; exitCode?: number | null },
    ): Error => {
      if (provider !== "gemini") {
        if (provider === MISTRAL_VIBE_ID) {
          const mapped = mapMistralVibeError(opts?.acpErrorCode, message, env);
          return Object.assign(new Error(mapped), { acpCode: opts?.acpErrorCode });
        }
        if (provider === OPENCODE_ID) {
          return Object.assign(new Error(mapOpenCodeError(opts?.acpErrorCode, message)), { acpCode: opts?.acpErrorCode });
        }
        const exitStderr = opts?.exitCode !== undefined ? stderr : undefined;
        const finalMessage =
          provider === COPILOT_PROVIDER_ID &&
          isCopilotAuthError(Object.assign(new Error(message), { acpCode: opts?.acpErrorCode }), exitStderr)
            ? COPILOT_SIGNED_OUT_MESSAGE
            : message;
        return Object.assign(new Error(finalMessage), { acpCode: opts?.acpErrorCode });
      }
      const stderrJson = parseGeminiStderrJson();
      const geminiDetails: GeminiFailureDetails = {};
      if (opts?.acpErrorCode !== undefined) geminiDetails.acpErrorCode = opts.acpErrorCode;
      if (opts?.acpErrorData !== undefined && stderrJson.rawError) {
        geminiDetails.acpErrorData = [opts.acpErrorData, stderrJson.rawError];
      } else if (opts?.acpErrorData !== undefined) {
        geminiDetails.acpErrorData = opts.acpErrorData;
      } else if (stderrJson.rawError) {
        geminiDetails.acpErrorData = stderrJson.rawError;
      }
      if (geminiStreamJsonError) geminiDetails.streamJsonError = geminiStreamJsonError;
      if (stderrJson.code !== undefined) geminiDetails.stderrJsonCode = stderrJson.code;
      if (stderrJson.status !== undefined) geminiDetails.stderrJsonStatus = stderrJson.status;

      return new ProviderTurnFailure({
        provider: "gemini",
        message,
        stderr: stderr.trim() || undefined,
        exitCode: opts?.exitCode ?? null,
        gemini: Object.keys(geminiDetails).length > 0 ? geminiDetails : undefined,
      });
    };

    const sendRpc = (method: string, params?: unknown): Promise<unknown> => {
      if (run.cancelled) {
        return Promise.reject(new Error("Turn cancelled"));
      }
      if (closedError) {
        return Promise.reject(closedError);
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        if (!isBuiltinProvider(provider) && method === "initialize") {
          const timer = setTimeout(() => {
            pendingRpc.delete(id);
            reject(new Error(provider === OPENCODE_ID
              ? OPENCODE_START_TIMEOUT_MESSAGE
              : "The ACP agent did not initialize in time."));
          }, Math.max(
            this.options.getConfig().catalogRefreshTimeoutMs,
            provider === OPENCODE_ID ? OPENCODE_START_TIMEOUT_MS : 0,
          ));
          pendingRpc.set(id, {
            resolve(value) { clearTimeout(timer); resolve(value); },
            reject(error) { clearTimeout(timer); reject(error); },
          });
        } else {
          pendingRpc.set(id, { resolve, reject });
        }
        writeNdjson(child, { jsonrpc: "2.0", id, method, params });
      });
    };

    let thread: HopliteThread = {};
    const replay = new HopliteReplay();
    /** What a turn that a restart interrupted has left to do. */
    let resumed: { follow?: string; answer?: string; refusal?: string } | undefined;
    const resumeRemoteRun = (): NonNullable<typeof resumed> => {
      const interrupted: string[] = [];
      for (const message of this.priorTurnMessages(state, assistantMessage).reverse()) {
        if (message.role !== "user") continue;
        interrupted.push(message.id.replace(/^msg-/, "turn-"));
        if (message.text !== RECOVERY_PROMPT) break;
      }
      if (!replay.endsWithOneOf(interrupted)) return { refusal: "The interrupted message is not the last one in the thread" };
      if (thread.activeRun) return { follow: thread.activeRun };
      if (thread.lastRun === "completed") return { answer: replay.answer };
      // The daemon stops the run when it closes, so this one still has work to do.
      if (thread.lastRun === "cancelled") return {};
      return { refusal: thread.lastRun === "failed"
        ? "The Hoplite run failed" : "Hoplite could not tell how the interrupted run ended" };
    };
    const runFailures = new Map<string, unknown>();
    const endedRuns = new Map<string, Record<string, unknown>>();
    let followedRun: { runId: string; rpc: number } | undefined;
    /** Resolves when a run that an earlier process started ends, and fails with this process. */
    const followRun = (runId: string) => new Promise<unknown>((resolve, reject) => {
      const end = endedRuns.get(runId);
      if (end) return resolve(end);
      if (closedError) return reject(closedError);
      followedRun = { runId, rpc: nextId++ };
      pendingRpc.set(followedRun.rpc, { resolve, reject });
    });
    const withdrawals = new Map<unknown, AbortController>();
    const acpToolRawInputs = new Map<string, unknown>();
    let remoteRun: Promise<unknown> | undefined;
    let remoteStop: Promise<void> | undefined;
    const threadLink = () => (thread.url ? `: ${thread.url}` : ".");
    // Gemini has no concurrent prompt contract. Antigravity supports one below.
    run.cancelHook = () => {
      confirmSlot?.close();
      if (remoteStop) return remoteStop;
      if (acpSessionId) {
        writeNdjson(child, {
          jsonrpc: "2.0",
          // Hoplite's cancel stops only a run that this process prompted.
          ...(resumed?.follow || (hoplite && run.compact && followedRun) ? { id: nextId++, method: "_hoplite/thread/stop" } : { method: "session/cancel" }),
          params: { sessionId: acpSessionId },
        });
      }
      if (remoteRun) return (remoteStop = confirmRemoteStop(remoteRun));
    };
    // The run is in the cloud, so ending the CLI before the stop arrives would leave it working.
    const confirmRemoteStop = async (remote: Promise<unknown>) => {
      const limit = run.cancelReason === "daemon_restart" ? REMOTE_STOP_ON_EXIT_MS : REMOTE_STOP_MS;
      let timer: NodeJS.Timeout | undefined;
      const stopped = await Promise.race([
        remote.then(() => true, () => false),
        new Promise<boolean>((resolve) => { timer = setTimeout(resolve, limit, false); }),
      ]);
      clearTimeout(timer);
      if (stopped) return;
      appendText(`\n\n[Hoplite did not confirm the stop. The run may continue in Hoplite${threadLink()}]`);
      throw new Error("Hoplite did not confirm the stop.");
    };

    attachNdjsonReader(
      child,
      (msg) => {
        if (typeof msg["id"] === "number" && !("method" in msg) && pendingRpc.has(msg["id"])) {
          const slot = pendingRpc.get(msg["id"])!;
          pendingRpc.delete(msg["id"]);
          if (msg["error"]) {
            const errRec = isRecord(msg["error"]) ? msg["error"] : null;
            const errMsg =
              errRec && typeof errRec["message"] === "string"
                ? errRec["message"]
                : `${errorName} ACP error`;
            slot.reject(
              buildAcpFailure(clean(errMsg), {
                acpErrorCode:
                  errRec && typeof errRec["code"] === "number" ? errRec["code"] : undefined,
                acpErrorData: sensitive.length ? undefined : errRec?.["data"],
              }),
            );
          } else {
            // A live run's activity can be in the same chunk as the answer that ends the replay.
            if (hoplite && loadingHistory) {
              thread = hopliteThread(msg["result"]);
              if (input.recovery) resumed = resumeRemoteRun();
              loadingHistory = resumed?.refusal !== undefined;
            }
            slot.resolve(msg["result"]);
          }
          return;
        }

        // Handle Gemini headless stream-json error result if emitted
        if (
          provider === "gemini" &&
          msg["type"] === "result" &&
          msg["status"] === "error"
        ) {
          const errObj = isRecord(msg["error"]) ? msg["error"] : null;
          const errMsg =
            errObj && typeof errObj["message"] === "string"
              ? errObj["message"]
              : typeof msg["message"] === "string"
                ? msg["message"]
                : "Gemini stream-json error";
          geminiStreamJsonError = errMsg;
          const err = buildAcpFailure(errMsg);
          if (!closedError) closedError = err;
          for (const p of pendingRpc.values()) p.reject(err);
          pendingRpc.clear();
          return;
        }

        const method = typeof msg["method"] === "string" ? msg["method"] : "";
        const params = isRecord(msg["params"]) ? msg["params"] : {};

        if (method === "session/request_permission" && msg["id"] !== undefined) {
          const toolCall = isRecord(params["toolCall"]) ? params["toolCall"] : {};
          const respond = (outcome: Record<string, string>) =>
            writeNdjson(child, { jsonrpc: "2.0", id: msg["id"], result: { outcome } });
          // ACP wants `cancelled` for every request of a stopped turn, including late ones.
          if (run.cancelled) {
            respond({ outcome: "cancelled" });
            return;
          }
          const question = hoplite ? hopliteQuestion(toolCall, thread.url) : null;
          if (question !== null) {
            appendText(`${assistantMessage.text.trim() ? "\n\n" : ""}${clean(question)}\n\n`);
            respond({ outcome: "cancelled" });
            return;
          }
          // Custom agents may send only the call ID and leave the details to `tool_call`.
          const isCustom = !isBuiltinProvider(provider);
          const detailsElsewhere = isCustom && toolCall["rawInput"] === undefined;
          const known = detailsElsewhere
            ? assistantMessage.toolCalls.find((t) => t.id === toolCall["toolCallId"])
            : undefined;
          const knownRawInput =
            detailsElsewhere && typeof toolCall["toolCallId"] === "string"
              ? acpToolRawInputs.get(toolCall["toolCallId"])
              : undefined;
          const knownInfo =
            knownRawInput !== undefined ? summarizeInput(knownRawInput, { allowProse: false }) : undefined;
          const toolName =
            typeof toolCall["title"] === "string"
              ? toolCall["title"]
              : typeof toolCall["kind"] === "string"
                ? toolCall["kind"]
                : (known?.name ?? "Tool");
          const optionsList = Array.isArray(params["options"]) ? params["options"] : [];
          const info = summarizeInput(preview(toolCall["rawInput"] ?? toolCall), { allowProse: false });
          // Preserve the original arguments for the private grant key. Only the preview is masked.
          // The daemon applies the access mode to its own tools.
          const isOwnTool =
            hasAgentTools && (provider === "gemini" || provider === "antigravity") &&
            acpRequestedMcpServer(provider, toolCall) === AGENT_TOOLS_SERVER;
          const withdrawn = new AbortController();
          withdrawals.set(msg["id"], withdrawn);
          const explicitAcpCategory =
            known?.kind ??
            classifyToolKind(
              clean(toolName),
              typeof toolCall["kind"] === "string" ? toolCall["kind"] : undefined,
            );
          const answer: Promise<PermissionDecision> = isOwnTool
            ? Promise.resolve("allow_once")
            : this.requestPermissionFromUser(state, run.turnId, input.mode, {
                toolName: clean(toolName),
                category: explicitAcpCategory,
                summary: clean(knownInfo?.summary || info.summary || `Approve ${toolName}`),
                command: (knownInfo?.command ?? info.command) && clean((knownInfo?.command ?? info.command)!),
                filePath: (knownInfo?.filePath ?? info.filePath) && clean((knownInfo?.filePath ?? info.filePath)!),
                cwd: (knownInfo?.cwd ?? info.cwd) && clean((knownInfo?.cwd ?? info.cwd)!),
                input: clean(known?.input ?? info.formatted ?? ""),
                // Call IDs can repeat across turns, so without the input a grant covers one turn.
                rawInput: detailsElsewhere
                  ? { toolCall, input: known?.input, turnId: run.turnId }
                  : sensitive.length ? toolCall : (toolCall["rawInput"] ?? toolCall),
              }, withdrawn.signal);

          void answer.then((decision) => {
            withdrawals.delete(msg["id"]);
            if (run.cancelled || withdrawn.signal.aborted) {
              respond({ outcome: "cancelled" });
              return;
            }
            const pickOption = (preferredKinds: string[]): string | null => {
              for (const kind of preferredKinds) {
                const found = optionsList.find(
                  (o) => isRecord(o) && typeof o["kind"] === "string" && o["kind"] === kind,
                );
                if (isRecord(found) && typeof found["optionId"] === "string") {
                  return found["optionId"];
                }
              }
              return null;
            };

            // Always reply allow_once over ACP (never allow_always) so Gomsoon's exact SHA-256
            // grant table handles repeats instead of delegating to a broader/persistent CLI rule.
            const optionId = pickOption(
              decision === "deny" ? ["reject_once", "reject_always"] : ["allow_once"],
            );
            respond(optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" });
          });
          return;
        }

        if (method && msg["id"] !== undefined) {
          writeNdjson(child, {
            jsonrpc: "2.0",
            id: msg["id"],
            error: { code: -32601, message: `Unsupported ACP request: ${method}` },
          });
          return;
        }

        if (method === "session/update" && isRecord(params.update) && typeof params.sessionId === "string") {
          const update = params.update;
          if (update.sessionUpdate === "config_option_update" && params.sessionId === acpSessionId &&
              Array.isArray(update.configOptions)) effortConfig = update;
          if (update.sessionUpdate === "available_commands_update" ||
              (!loadingHistory && update.sessionUpdate === "usage_update")) {
            if (params.sessionId === acpSessionId) contextUpdate(update);
            else if (!acpSessionId && earlyContext.size < 8) {
              // Notifications can arrive in the same stdout chunk as the session/new response.
              const buffered = earlyContext.get(params.sessionId) ?? [];
              if (buffered.length < 8) buffered.push(update);
              earlyContext.set(params.sessionId, buffered);
            }
          }
        }
        // The request was decided somewhere else, such as in the agent's own app.
        if (method === "$/cancel_request") {
          withdrawals.get(params["requestId"])?.abort();
          return;
        }
        if (hoplite && method === "_hoplite/run_failed") {
          runFailures.set(String(params["runId"]), params["failure"]);
          return;
        }
        if (hoplite && method === "_hoplite/run_status") {
          const runId = String(params["runId"]);
          const end = hopliteRunEnd(params["status"], runFailures.get(runId));
          if (!end) return;
          endedRuns.set(runId, end);
          if (followedRun?.runId === runId) {
            pendingRpc.get(followedRun.rpc)?.resolve(end);
            pendingRpc.delete(followedRun.rpc);
          }
          return;
        }
        // Suppress replayed historical chunks emitted while session/load is hydrating context.
        if (loadingHistory) {
          if (hoplite && isRecord(params["update"])) replay.read(params["update"]);
          return;
        }

        if (method === "session/update" && isRecord(params["update"])) {
          const update = params["update"];
          const kind = update["sessionUpdate"];
          if (kind === "session_info_update" && acpSessionId && params["sessionId"] === acpSessionId) {
            this.providerTitle(state, typeof update.title === "string" ? clean(update.title) : undefined);
          }
          if (
            kind === "agent_thought_chunk" &&
            isRecord(update["content"]) &&
            typeof update["content"]["text"] === "string"
          ) {
            commitAcpNativeId();
            execOpts.onFirstOutput?.();
            if (!activeAcpThoughtId) {
              activeAcpThoughtId = `acp-think-${assistantMessage.thoughts?.length ?? 0}`;
            }
            this.upsertThought(state, assistantMessage, run.turnId, {
              id: activeAcpThoughtId,
              delta: clean(update["content"]["text"]),
            });
          } else if (kind === "plan") {
            commitAcpNativeId();
            execOpts.onFirstOutput?.();
            const entries = extractPlanEntries(update["entries"] ?? update["steps"]);
            if (entries) {
              this.updatePlan(
                state,
                assistantMessage,
                run.turnId,
                entries.map((e) => ({ ...e, content: clean(e.content) })),
              );
            }
          } else if (
            kind === "agent_message_chunk" &&
            isRecord(update["content"]) &&
            typeof update["content"]["text"] === "string"
          ) {
            finishAcpThought();
            commitAcpNativeId();
            execOpts.onFirstOutput?.();
            const text = update["content"]["text"];
            for (const shown of execOpts.quotaGate?.push(text) ?? [text]) streamText(shown);
          } else if (kind === "tool_call" || kind === "tool_call_update") {
            finishAcpThought();
            commitAcpNativeId();
            execOpts.onFirstOutput?.();
            const isUpdate = kind === "tool_call_update";
            for (const held of execOpts.quotaGate?.release() ?? []) appendText(held);
            if (!isUpdate) {
              sawToolSinceLastText = true;
            }
            const id =
              typeof update["toolCallId"] === "string"
                ? update["toolCallId"]
                : `acp-${randomUUID()}`;
            const rawName =
              typeof update["title"] === "string"
                ? update["title"]
                : typeof update["kind"] === "string"
                  ? update["kind"]
                  : undefined;
            const rawStatus = typeof update["status"] === "string" ? update["status"] : undefined;
            const mappedStatus: ChatToolCall["status"] | undefined =
              rawStatus === undefined
                ? isUpdate
                  ? undefined
                  : "running"
                : rawStatus === "completed"
                  ? "done"
                  : rawStatus === "failed" || rawStatus === "cancelled"
                    ? "error"
                    : "running";
            const display = preview(update) as Record<string, unknown>;
            const hasRawInput = display["rawInput"] !== undefined && display["rawInput"] !== null;
            if (hasRawInput) acpToolRawInputs.set(id, display["rawInput"]);
            const info = hasRawInput ? summarizeInput(display["rawInput"]) : undefined;
            // OpenCode puts the text into `content` and only details such as the exit code into `rawOutput`.
            const openCodeOutput = provider === OPENCODE_ID ? extractAcpContentText(display["content"]) : undefined;
            const contentOutput = openCodeOutput !== undefined
              ? truncateText(openCodeOutput)
              : display["rawOutput"] !== undefined && display["rawOutput"] !== null
                ? truncateText(
                    typeof display["rawOutput"] === "string"
                      ? display["rawOutput"]
                      : JSON.stringify(display["rawOutput"]),
                  )
                : display["content"] !== undefined && display["content"] !== null
                  ? (() => {
                      const extracted = extractAcpContentText(display["content"]);
                      return extracted !== undefined ? truncateText(extracted) : undefined;
                    })()
                  : undefined;

            const rawKind = typeof update["kind"] === "string" ? update["kind"] : undefined;
            const rawInputRec = isRecord(display["rawInput"]) ? display["rawInput"] : null;
            const acpMcpServer =
              rawInputRec && typeof rawInputRec["ServerName"] === "string" && rawInputRec["ServerName"]
                ? rawInputRec["ServerName"]
                : undefined;
            const acpMcpTool =
              rawInputRec && typeof rawInputRec["ToolName"] === "string" && rawInputRec["ToolName"]
                ? rawInputRec["ToolName"]
                : rawName && /^MCP Tool\s+(.+)$/i.test(rawName)
                  ? rawName.replace(/^MCP Tool\s+/i, "").trim()
                  : undefined;
            this.upsertToolCall(state, assistantMessage, run.turnId, {
              id: clean(id) === id ? id : createHash("sha256").update(id).digest("hex"),
              ...(rawName !== undefined ? { name: clean(rawName) } : isUpdate ? {} : { name: "Tool" }),
              ...(acpMcpServer ? { mcpServer: clean(acpMcpServer) } : {}),
              ...(acpMcpTool ? { mcpTool: clean(acpMcpTool) } : {}),
              ...(rawName !== undefined || rawKind !== undefined
                ? { kind: classifyToolKind(rawName ?? "Tool", rawKind) }
                : {}),
              ...(mappedStatus !== undefined ? { status: mappedStatus } : {}),
              ...(info !== undefined ? { summary: clean(info.summary), input: info.formatted && clean(info.formatted) } : {}),
              ...(contentOutput !== undefined ? { output: clean(contentOutput) } : {}),
            });
            if (
              (rawName && /^update_steps$/i.test(rawName)) &&
              isRecord(display["rawInput"])
            ) {
              const entries = extractPlanEntries(display["rawInput"]["steps"]);
              if (entries) {
                this.updatePlan(
                  state,
                  assistantMessage,
                  run.turnId,
                  entries.map((e) => ({ ...e, content: clean(e.content) })),
                );
              }
            }
          }
        }
      },
      (oversizedErr) => {
        closedError = oversizedErr;
        for (const p of pendingRpc.values()) p.reject(oversizedErr);
        pendingRpc.clear();
        void terminateProcessGroup(child, 200);
      },
    );

    const failProcess = (err: Error) => {
      if (!closedError) closedError = err;
      for (const p of pendingRpc.values()) p.reject(err);
      pendingRpc.clear();
    };

    child.once("error", (err) => failProcess(err));
    child.once("close", (code) =>
      failProcess(
        buildAcpFailure(
          stderr.trim() || `${errorName} ACP exited with status ${code ?? "unknown"}${hopliteExitReason(hopliteStderr)}`,
          { exitCode: code },
        ),
      ),
    );
    child.once("exit", (code) => {
      const drain = setTimeout(() => {
        failProcess(
          buildAcpFailure(
            stderr.trim() || `${errorName} ACP exited with status ${code ?? "unknown"}${hopliteExitReason(hopliteStderr)}`,
            { exitCode: code },
          ),
        );
      }, EXIT_DRAIN_MS);
      drain.unref();
    });

    try {
      const initRes = await sendRpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "gomsoon", version: "0.1.0" },
      });

      const caps =
        isRecord(initRes) && isRecord(initRes["agentCapabilities"])
          ? initRes["agentCapabilities"]
          : null;
      const sessionCaps = caps?.["sessionCapabilities"];
      nativeOpenCodeCompact = provider === OPENCODE_ID && isRecord(sessionCaps) && !!sessionCaps["delete"];
      acpCompact = nativeOpenCodeCompact || hoplite;
      acpAdjustable = provider === "antigravity" && isRecord(initRes) && supportsAgyWindow(initRes.agentInfo);
      if (provider === "antigravity" && !acpAdjustable) run.contextLimit = null;
      const version = isRecord(initRes) ? initRes["protocolVersion"] : undefined;
      if (!isBuiltinProvider(provider) && typeof version === "number" && version !== 1) {
        throw new Error(`${label} uses ACP protocol version ${version}, which is not supported.`);
      }

      const currentFiles = state.messages.at(-2)?.attachments ?? [];
      if (this.options.providerRegistry?.commandVersion(provider) && currentFiles.length && !acpAcceptsDirectories(caps)) {
        const promptCaps = caps?.["promptCapabilities"];
        if (!isRecord(promptCaps) || promptCaps["image"] !== true || run.attachments?.images.length !== currentFiles.length)
          throw new Error("This agent cannot receive these attachments. Remove the files and try again.");
      }
      let hasAllowAllOption = false;
      let allowAllValue: string | undefined;
      let resumedAcpSession = false;
      let openCodeSession: unknown;
      const readModelOption = (response: unknown) => {
        effortConfig = response;
        if (provider === OPENCODE_ID) openCodeSession = response;
        if (provider === "antigravity" || !isRecord(response) || !Array.isArray(response.configOptions)) return;
        const option = response.configOptions.find(o => isRecord(o) && (o.category === "model" || o.id === "model"));
        if (option && typeof option.id === "string") modelOption = option.id;
        if (provider === COPILOT_PROVIDER_ID) {
          const allowAll = response.configOptions.find(o => isRecord(o) && o.id === COPILOT_ALLOW_ALL_CONFIG_ID);
          if (allowAll && isRecord(allowAll)) {
            hasAllowAllOption = true;
            if (typeof allowAll["currentValue"] === "string") allowAllValue = allowAll["currentValue"];
          }
        }
      };
      let supportsSetMode = false;
      // A `session/load` answer may be null, which does not say whether the agent has modes.
      let modesUnknown = false;
      let offeredModes: unknown[] | undefined;
      let currentMode: unknown;
      const listedModes = (modes: unknown): unknown[] | undefined =>
        isRecord(modes) && Array.isArray(modes["availableModes"]) ? modes["availableModes"] : undefined;
      const mcpServers = acpMcpServers(run.agentTools, caps);
      hasAgentTools = mcpServers.length > 0;
      const extraDirectories =
        run.attachments && acpAcceptsDirectories(caps)
          ? { additionalDirectories: [run.attachments.directory] }
          : {};

      const recoverPrompt = () => buildStructuredContextHandoff({
        priorMessages: this.priorTurnMessages(state, assistantMessage),
        currentUserPrompt: input.request ?? input.prompt,
        partialAssistantText: assistantMessage.text,
        currentTurnToolCalls: assistantMessage.toolCalls,
        reason: "session_unavailable",
        agentSecrets: this.options.providerRegistry?.customSecrets(),
        secretValues: this.allSecrets(),
      });
      // A custom agent with no session to load gets the history in the prompt. Its ID may be
      // unsaved (an unusual format, or a stopped first turn), so `nativeId` alone cannot decide.
      // `input.request` is set when the prompt already carries a handoff.
      if (
        !isBuiltinProvider(provider) &&
        !(state.nativeId && caps?.["loadSession"]) &&
        (state.nativeId || input.request === undefined) &&
        this.priorTurnMessages(state, assistantMessage).some((m) => !m.plugin)
      ) {
        recoveredPrompt = recoverPrompt();
      }
      if (!execOpts.skipNativeResume && state.nativeId && caps?.["loadSession"]) {
        loadingHistory = true;
        try {
          const loadRes = await sendRpc("session/load", {
            sessionId: state.nativeId,
            cwd: state.cwd,
            mcpServers,
            ...extraDirectories,
          });
          if (!isBuiltinProvider(provider) && loadRes === null) modelOption = state.acpModelOption;
          readModelOption(loadRes);
          acpSessionId = state.nativeId;
          resumedAcpSession = true;
          initialPromptPrefix = undefined;
          supportsSetMode = isRecord(loadRes) ? isRecord(loadRes["modes"]) : true;
          modesUnknown = !isRecord(loadRes);
          if (isRecord(loadRes)) offeredModes = listedModes(loadRes["modes"]);
          if (isRecord(loadRes) && isRecord(loadRes["modes"])) currentMode = loadRes["modes"]["currentModeId"];
        } catch (loadErr) {
          if (
            run.cancelled ||
            closedError ||
            (provider === "antigravity" && isAgyAccountFailure(loadErr)) ||
            (provider === "gemini" && classifyProviderFailureForFallback("gemini", loadErr) !== "other") ||
            (provider === COPILOT_PROVIDER_ID && isCopilotAuthError(loadErr)) ||
            (provider === FX_ID &&
              ((loadErr as { acpCode?: number }).acpCode === FX_AUTH_REQUIRED || isFxSessionBusy(loadErr))) ||
            (provider === OPENCODE_ID && isOpenCodeSignedOut(loadErr))
          ) {
            throw loadErr;
          }
          if (hoplite) {
            // The thread may still hold a run, and a new one would do the same work again.
            if ((loadErr as { acpCode?: number }).acpCode !== HOPLITE_THREAD_NOT_FOUND) throw loadErr;
            if (input.recovery) {
              throw new Error("Hoplite could not find the interrupted thread, so nothing was sent. Check it in Hoplite.");
            }
          }
          if (provider !== "gemini" || state.pendingDirectoryChange) recoveredPrompt = recoverPrompt();
          // Fall back cleanly to a fresh session and inform the user.
          this.appendDelta(
            state,
            assistantMessage,
            run.turnId,
            `[Prior ${errorName} session could not be resumed; started a new session]\n\n`,
          );
        } finally {
          loadingHistory = false;
        }
      }

      if (resumed?.refusal) {
        throw new Error(`${resumed.refusal}, so nothing was sent. Check it in Hoplite${threadLink()}`);
      }
      if (run.compact && (!acpSessionId || recoveredPrompt || execOpts.promptOverride))
        throw new Error("This provider cannot compact without the original chat.");
      if (!acpSessionId) {
        const sessRes = await sendRpc("session/new", {
          cwd: state.cwd,
          mcpServers,
          ...extraDirectories,
        });
        if (isRecord(sessRes) && typeof sessRes["sessionId"] === "string") {
          readModelOption(sessRes);
          if (hoplite) thread = hopliteThread(sessRes);
          acpSessionId = sessRes["sessionId"];
          supportsSetMode = isRecord(sessRes["modes"]);
          offeredModes = listedModes(sessRes["modes"]);
          if (isRecord(sessRes["modes"])) currentMode = sessRes["modes"]["currentModeId"];
        } else {
          throw new Error(`${errorName} ACP did not return a sessionId`);
        }
      }

      for (const update of earlyContext.get(acpSessionId) ?? []) contextUpdate(update);
      earlyContext.clear();
      if (!run.cancelled && !closedError) {
        const targetModeId =
          provider === COPILOT_PROVIDER_ID ? resolveCopilotAcpModeId(input.mode, offeredModes) : modeId;
        // In `auto` this client answers every request itself, and `ask` is how a session without
        // modes behaves. Anything else must be confirmed, or the chat would not run as it says.
        let confirmed =
          provider !== COPILOT_PROVIDER_ID && !supportsSetMode && (input.mode === "auto" || input.mode === "ask");
        // A custom agent may accept any ID, so never ask it for a mode it does not list.
        const unlisted = !isBuiltinProvider(provider) && offeredModes !== undefined &&
          !offeredModes.some((m) => isRecord(m) && m["id"] === targetModeId);
        if (provider === FX_ID) {
          // Set at launch. `session/set_mode` would also change the user's own fx settings.
          confirmed = currentMode === modeId;
        } else if (supportsSetMode && !unlisted) {
          try {
            await sendRpc("session/set_mode", {
              sessionId: acpSessionId,
              modeId: targetModeId,
            });
            confirmed = true;
          } catch (err) {
            if (run.cancelled || closedError) throw err;
            if (provider === "antigravity" && isAgyAccountFailure(err)) throw err;
            if (provider === "gemini" && classifyProviderFailureForFallback("gemini", err) !== "other") throw err;
            if (provider === COPILOT_PROVIDER_ID && isCopilotAuthError(err, stderr)) throw err;
            // "Method not found" after a null load: this agent has no modes at all.
            confirmed = !isBuiltinProvider(provider) && modesUnknown && input.mode === "ask" &&
              (err as { acpCode?: number }).acpCode === -32601;
          }
        }
        if (confirmed && provider === COPILOT_PROVIDER_ID) {
          const setAllowAll = async (desired: string): Promise<boolean> => {
            try {
              const res = await sendRpc("session/set_config_option", {
                sessionId: acpSessionId,
                configId: COPILOT_ALLOW_ALL_CONFIG_ID,
                value: desired,
              });
              if (isRecord(res) && Array.isArray(res["configOptions"])) {
                const updated = res["configOptions"].find(
                  (opt) => isRecord(opt) && opt["id"] === COPILOT_ALLOW_ALL_CONFIG_ID,
                );
                if (isRecord(updated) && typeof updated["currentValue"] === "string") {
                  allowAllValue = updated["currentValue"];
                  return allowAllValue === desired;
                }
              }
              return true;
            } catch (err) {
              if (run.cancelled || closedError) throw err;
              if (isCopilotAuthError(err)) throw err;
              return false;
            }
          };

          if (input.mode === "auto") {
            confirmed = (hasAllowAllOption || modesUnknown) && (await setAllowAll(COPILOT_ALLOW_ALL_ON));
          } else if (hasAllowAllOption) {
            if (allowAllValue !== COPILOT_ALLOW_ALL_OFF) {
              confirmed = await setAllowAll(COPILOT_ALLOW_ALL_OFF);
            }
          } else if (resumedAcpSession || modesUnknown) {
            // A resumed session may have had allow_all enabled previously; fail closed unless confirmed off.
            confirmed = await setAllowAll(COPILOT_ALLOW_ALL_OFF);
          }
        }
        if (provider === OPENCODE_ID) {
          const agent = openCodeAgentFor(input.mode, openCodeSession, env);
          confirmed = agent !== undefined && openCodeAgent(await sendRpc("session/set_config_option", {
            sessionId: acpSessionId, configId: "mode", value: agent,
          })) === agent;
        }
        if (!confirmed) {
          throw new Error(
            `${label} did not switch to the permission this chat is set to, so the message was not sent. Choose another permission and send it again.`,
          );
        }
      }

      const sendsPrompt = resumed?.follow === undefined && resumed?.answer === undefined;
      if (model && sendsPrompt && !run.cancelled && !closedError) {
        const current = isRecord(effortConfig) ? effortConfig.models : undefined;
        if (modelOption || !isRecord(current) || current.currentModelId !== model) effortConfig = undefined;
        const selection = modelOption
          ? sendRpc("session/set_config_option", { sessionId: acpSessionId, configId: modelOption, value: model })
          : sendRpc("session/set_model", { sessionId: acpSessionId, modelId: model });
        const selected = await selection.catch((err) => {
          if (run.cancelled || closedError) throw err;
          if (provider === "antigravity" && isAgyAccountFailure(err)) throw err;
          if (provider === "gemini" && classifyProviderFailureForFallback("gemini", err) !== "other") throw err;
          if (execOpts.noOtherModelOn) {
            throw new ModelNotOnAccountError(input.model!, execOpts.noOtherModelOn.accountLabel);
          }
          throw new Error(
            `${label} did not accept the model ${model}, so the message was not sent. Choose another model and send it again.`,
          );
        });
        if (isRecord(selected) && Array.isArray(selected.configOptions)) effortConfig = selected;
        if (modelOption) {
          const options = isRecord(effortConfig) ? effortConfig.configOptions : undefined;
          const reported = Array.isArray(options) && options.find(o => isRecord(o) && o.id === modelOption);
          if (!isRecord(reported) || reported.currentValue !== model)
            throw new Error(`${label} did not switch to the requested model. The message was not sent.`);
        }
      }

      if (sendsPrompt && !run.compact && input.reasoningEffort && provider !== "antigravity") {
        const value = input.reasoningEffort;
        // Legacy set_model can deliver its options in a separate notification.
        for (let waited = 0; !modelOption && !effortConfig && waited < 1000 && !run.cancelled && !closedError; waited += 25)
          await new Promise(resolve => setTimeout(resolve, 25));
        const option = acpEffort(effortConfig);
        const refused = () => new Error(`${label} did not accept this effort. Choose another level before sending.`);
        if (!option?.options?.some(o => o.value === value)) throw refused();
        if (option.currentValue !== value || (model && !modelOption)) {
          const result = await sendRpc("session/set_config_option", {
            sessionId: acpSessionId, configId: option.id, value,
          });
          const applied = acpEffort(result);
          if (applied?.id !== option.id || applied.currentValue !== value) throw refused();
        }
      }

      const prompt = recoveredPrompt ?? execOpts.promptOverride ?? input.prompt;
      let promptText = initialPromptPrefix ? `${initialPromptPrefix}\n\n${prompt}` : prompt;
      if (provider === OPENCODE_ID && promptText.trimStart().startsWith("/")) {
        // The command list follows the session response on its own.
        for (let waited = 0; !openCodeCommands && waited < 1000 && !run.cancelled && !closedError; waited += 25) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        // OpenCode 2, which can delete sessions, always uses its own /compact. In OpenCode 1 a listed one is the user's.
        if (nativeOpenCodeCompact) {
          openCodeCommands ??= new Set();
          openCodeCommands.delete("compact");
        }
        promptText = openCodePrompt(promptText, openCodeCommands, input.mode);
      }
      if (run.compact && provider !== "gemini" && provider !== "antigravity") {
        for (let waited = 0; !acpCompact && waited < 1000 && !run.cancelled && !closedError; waited += 25)
          await new Promise(resolve => setTimeout(resolve, 25));
        if (!acpCompact || promptText !== "/compact") throw new Error("Native compaction is unavailable for this chat.");
      }
      const blocks = await acpPrompt(
        promptText,
        run.attachments?.images ?? [],
        caps,
      );
      if (hoplite) {
        // The run outlives this process, so the way back to it is on disk before it starts.
        commitAcpNativeId();
        if (state.nativeId !== acpSessionId) {
          throw new Error("The Hoplite thread's ID could not be saved, so the message was not sent.");
        }
        await this.persistSession(state);
      }
      const compactThread = async () => {
        if (thread.activeRun) throw new Error("Wait for the Hoplite run to finish before compacting.");
        const reply = await sendRpc("_hoplite/thread/compact", { sessionId: acpSessionId });
        const result = isRecord(reply) ? reply.result : undefined;
        if (!isRecord(result) || typeof result.runId !== "string") throw new Error("Hoplite did not start compaction.");
        const end = hopliteRunEnd(result.status) ?? await followRun(result.runId);
        if (!isRecord(end) || end.stopReason !== "end_turn") throw new Error("Hoplite did not finish compaction.");
        run.compacted = true;
        return end;
      };
      let activePrompt = hoplite && run.compact ? compactThread()
        : resumed?.follow ? followRun(resumed.follow)
        : resumed?.answer !== undefined ? Promise.resolve(appendText(clean(resumed.answer)))
        : sendRpc("session/prompt", {
          sessionId: acpSessionId,
          prompt: blocks,
          ...(hoplite ? { _meta: { hoplite: {
            clientMessageId: run.turnId,
            // Hoplite refuses a plain prompt while an earlier run is still working.
            ...(thread.activeRun ? { delivery: "steer" } : {}),
          } } } : {}),
        });
      if (hoplite) {
        remoteRun = activePrompt;
        activePrompt = remoteRun.then(
          (response) => {
            const failure = hopliteRunFailure(response);
            if (failure) throw new Error(clean(failure));
            if (!run.cancelled && isRecord(response) && response["stopReason"] === "cancelled") {
              appendText("\n\n[Stopped in Hoplite]");
            }
          },
          (error: Error & { acpCode?: number }) => {
            if (run.cancelled || (error.acpCode !== undefined && RPC_REFUSALS.has(error.acpCode))) throw error;
            throw new Error(
              `${error.message.replace(/\.$/, "")}. The message was not sent again. Its run may continue in Hoplite${threadLink()}`,
            );
          },
        );
      }
      // Antigravity yields the open prompt when it takes another on the same
      // session. Keep the process alive through the most recent prompt.
      if (provider === "antigravity") {
        run.steer = (text) => {
          if (run.cancelled || closedError || !child.stdin.writable) return Promise.resolve("unsupported");
          const next = sendRpc("session/prompt", {
            sessionId: acpSessionId, prompt: [{ type: "text", text }],
          });
          activePrompt = Promise.all([activePrompt, next]);
          // A concurrent request may fail before the preceding prompt ends.
          void activePrompt.catch(() => undefined);
          return next.then(() => "accepted" as const, () => "unknown" as const);
        };
      }
      for (;;) {
        const current = activePrompt;
        await current;
        if (current === activePrompt) break;
      }
      if (heldText) appendText(heldText);
      commitAcpNativeId();
      const refused = execOpts.quotaGate?.take();
      if (refused) throw new AgyQuotaError(refused);
    } finally {
      confirmSlot?.close();
      finishAcpThought();
      run.steer = undefined;
      await terminateProcessGroup(child, 300);
      if (run.child === child) {
        run.child = undefined;
        run.cancelHook = undefined;
      }
    }
  }
}

type SteerOutcome = Awaited<ReturnType<NonNullable<ActiveTurnRun["steer"]>>>;

/** How long Claude has, after a result, to start on a message it had not read. */
const CLAUDE_STEER_PICKUP_MS = 10_000;

function extractClaudeResultError(
  msg: Record<string, unknown>,
  lastErrorText: string | null,
): string | null {
  if (typeof msg["result"] === "string" && msg["result"].trim()) {
    return msg["result"];
  }
  if (typeof msg["error"] === "string" && msg["error"].trim()) {
    return msg["error"];
  }
  if (Array.isArray(msg["errors"])) {
    const joined = msg["errors"]
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim())
      .join("\n");
    if (joined) return joined;
  }
  return lastErrorText;
}
/** How long an ended Codex turn waits for the answer to a steer still on its way. */
const CODEX_STEER_ANSWER_MS = 1_000;
/** JSON-RPC codes for a request the server turned down without acting on it. */
const RPC_REFUSALS: ReadonlySet<number> = new Set([-32600, -32601, -32602]);
