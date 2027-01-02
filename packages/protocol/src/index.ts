import {
  SandboxModeSchema,
  UpdateWorkspaceSandboxRequestSchema,
  resolveSandboxMode,
  type SandboxMode,
  type UpdateWorkspaceSandboxRequest,
} from "./sandbox.js";
export {
  SandboxModeSchema,
  UpdateWorkspaceSandboxRequestSchema,
  resolveSandboxMode,
  type SandboxMode,
  type UpdateWorkspaceSandboxRequest,
};
import { z } from "zod";
import {
  AttachmentIdSchema,
  ChatAttachmentSchema,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "./attachments.js";
import { PlaceholderBranchSchema, WorkspaceGitSchema, WorkspaceWorktreeSchema } from "./worktrees.js";

export * from "./attachments.js";
export * from "./marketplace.js";
export * from "./inline.js";
export * from "./team.js";
export * from "./updates.js";
export * from "./worktrees.js";
export * from "./pr.js";

/** Providers with managed accounts. */
export const ProviderIdSchema = z.enum(["claude", "codex", "antigravity", "gemini"]);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const PROVIDER_IDS: readonly ProviderId[] = ProviderIdSchema.options;

import { ChatSessionProviderSchema } from "./provider-id.js";
export * from "./provider-id.js";

/** Built-in picker order. Additional providers come from host discovery. */
export const CHAT_PROVIDER_IDS = PROVIDER_IDS;
export function isBuiltinProvider(id: string): id is ProviderId {
  return ProviderIdSchema.safeParse(id).success;
}

const SpeedId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const SpeedSchema = z.object({ id: SpeedId, label: z.string().trim().min(1).max(80) });
export const ModelDescriptorSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  provider: ChatSessionProviderSchema,
  description: z.string().optional(),
  isDefault: z.boolean().default(false),
  supportsReasoningEffort: z.boolean().default(false),
  speeds: z.array(SpeedSchema).optional(),
  reasoningLevels: z.array(z.string()).default([]),
  reasoningLabels: z.record(z.string(), z.string()).optional(),
  /** The provider could not confirm this model’s choices. Keep a saved value until the next refresh. */
  effortDiscoveryFailed: z.boolean().optional(),
  /** The effort the CLI runs the model with when none is chosen. */
  defaultReasoningLevel: z.string().optional(),
  /** Other names the CLI takes for the model, such as `opus`. */
  aliases: z.array(z.string()).optional(),
  /** False for a Claude model that cannot run in Claude Code's own auto mode. */
  supportsAutoMode: z.boolean().optional(),
});
export type ModelDescriptor = z.infer<typeof ModelDescriptorSchema>;

export const ProviderCommandOverrideSchema = z.union([
  z.string().min(1),
  z.array(z.string().min(1)).min(1),
]);
export type ProviderCommandOverride = z.infer<typeof ProviderCommandOverrideSchema>;

export const ProviderProfileModelSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
  supportsReasoningEffort: z.boolean().optional(),
  reasoningLevels: z.array(z.string()).optional(),
  reasoningLabels: z.record(z.string(), z.string()).optional(),
  defaultReasoningLevel: z.string().optional(),
});
export type ProviderProfileModel = z.infer<typeof ProviderProfileModelSchema>;

export const ProviderConfigSchema = z.object({
  command: ProviderCommandOverrideSchema.optional(),
  env: z.record(z.string(), z.string()).default({}),
  unsetEnv: z.array(z.string().min(1)).default([]),
  enabled: z.boolean().default(true),
  models: z.array(ProviderProfileModelSchema).optional(),
  additionalModels: z.array(ProviderProfileModelSchema).default([]),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const AgentProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  provider: ChatSessionProviderSchema,
  model: z.string().min(1).optional(),
  modeId: z.string().min(1).optional(),
  reasoningEffort: z.string().min(1).optional(),
  systemPrompt: z.string().optional(),
  appendSystemPrompt: z.string().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  notes: z.string().optional(),
  icon: z.string().optional(),
  color: z.string().optional(),
});
export type AgentProfile = z.infer<typeof AgentProfileSchema>;

export const ProviderErrorCodeSchema = z.enum([
  "binary_not_found",
  "auth_required",
  "disabled",
  "timeout",
  "process_exit",
  "protocol_error",
  "catalog_parse_error",
  "spawn_error",
]);
export type ProviderErrorCode = z.infer<typeof ProviderErrorCodeSchema>;

export const ProviderStatusErrorSchema = z.object({
  code: ProviderErrorCodeSchema,
  message: z.string().min(1),
  exitCode: z.number().int().nullable().optional(),
  stderr: z.string().optional(),
});
export type ProviderStatusError = z.infer<typeof ProviderStatusErrorSchema>;

/**
 * How much an agent may do without asking. The names are Gomsoon's own; each CLI calls them something
 * else, and `auto` and Codex's `ask` are what earlier versions saved, so they keep their meaning:
 *
 * - `plan`: reads and plans.
 * - `ask`: asks before edits and commands.
 * - `edits`: edits files without asking. In Codex, works in the folder and asks to go outside it.
 * - `review`: the CLI's own reviewer decides in place of the user.
 * - `auto`: never asks. Only Codex still keeps its sandbox.
 * - `full`: Codex without a sandbox.
 */
export const PermissionModeSchema = z.enum(["full", "auto", "review", "edits", "ask", "plan"]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

/** A higher number lets an agent do more without asking. */
export const ACCESS_RANK: Record<PermissionMode, number> = {
  plan: 0,
  ask: 1,
  edits: 2,
  review: 3,
  auto: 4,
  full: 5,
};

type AccessProvider = z.infer<typeof ChatSessionProviderSchema>;

const ACCEPTED_MODES: Record<ProviderId, readonly PermissionMode[]> = {
  claude: ["auto", "review", "edits", "ask", "plan"],
  codex: ["full", "auto", "review", "edits", "ask", "plan"],
  antigravity: ["auto", "review", "edits", "ask", "plan"],
  gemini: ["auto", "edits", "ask", "plan"],
};

/** The access modes a provider can run in, from the one that may do most. */
export function accessModesFor(provider: AccessProvider): PermissionMode[] {
  if (provider === "copilot" || provider === "opencode") return ["auto", "ask", "plan"];
  if (provider === "fx") return ["auto", "review", "ask"];
  return isBuiltinProvider(provider) ? [...ACCEPTED_MODES[provider]] : ["ask"];
}

/** The modes the provider's own CLI offers, from least to most permissive. */
const OFFERED_MODES: Record<ProviderId, readonly PermissionMode[]> = {
  claude: ["plan", "ask", "edits", "review", "auto"],
  // Codex itself has no `ask` or `auto`: only chats that already use them keep them.
  codex: ["plan", "edits", "review", "full"],
  antigravity: ["plan", "ask", "edits", "review", "auto"],
  gemini: ["plan", "ask", "edits", "auto"],
};

export function offeredModes(provider: AccessProvider): PermissionMode[] {
  if (provider === "copilot" || provider === "opencode") return ["plan", "ask", "auto"];
  if (provider === "fx") return ["ask", "review", "auto"];
  return isBuiltinProvider(provider) ? [...OFFERED_MODES[provider]] : ["ask"];
}

/** The mode a new chat starts in, which is the one the CLI starts in at a terminal. */
export function defaultMode(provider: AccessProvider): PermissionMode {
  return provider === "claude" || provider === "fx" ? "review" : provider === "codex" ? "edits" : "ask";
}

/** The mode a new schedule starts in: nobody may be there to answer, so the CLI's reviewer does. */
export function defaultScheduleMode(provider: AccessProvider): PermissionMode {
  return accessModesFor(provider).includes("review") ? "review" : defaultMode(provider);
}

/** The mode itself, or the closest one the provider has that lets an agent do no more. */
export function supportedMode(provider: AccessProvider, mode: PermissionMode): PermissionMode {
  return accessModesFor(provider).find((own) => ACCESS_RANK[own] <= ACCESS_RANK[mode]) ?? "plan";
}

/** Whether nothing holds the agent back: no questions, no reviewer and no sandbox. */
export function isUnrestricted(provider: AccessProvider, mode: PermissionMode): boolean {
  return mode === "full" || (mode === "auto" && provider !== "codex");
}

const MODE_PLAN = { label: "Plan", detail: "Reads and plans, changes nothing" };
const MODE_BEFORE_CHANGES = "Asks before edits and commands";
const MODE_EDITS = "Edits files without asking; asks before other actions";
const MODE_NEVER_ASKS = "Runs everything without asking";

/** Each CLI's own names for the modes. */
const MODE_TEXT: Record<
  ProviderId,
  Partial<Record<PermissionMode, { label: string; detail: string }>>
> = {
  claude: {
    ask: { label: "Manual", detail: MODE_BEFORE_CHANGES },
    edits: { label: "Accept edits", detail: MODE_EDITS },
    plan: MODE_PLAN,
    review: { label: "Auto", detail: "A safety check reviews each action instead of you" },
    auto: { label: "Bypass permissions", detail: MODE_NEVER_ASKS },
  },
  codex: {
    edits: { label: "Default permissions", detail: "Works in the project; asks before it goes outside it" },
    review: { label: "Auto-review", detail: "Works in the project; a reviewer answers for you beyond it" },
    full: { label: "Full access", detail: "No sandbox: uses the network and any file without asking" },
    plan: MODE_PLAN,
    ask: { label: "Ask first", detail: "Asks before commands that Codex does not trust" },
    auto: { label: "Project only", detail: "Works in the project without asking. No network" },
  },
  antigravity: {
    ask: { label: "Default", detail: MODE_BEFORE_CHANGES },
    edits: { label: "Accept edits", detail: MODE_EDITS },
    review: { label: "Auto", detail: "A safety check reviews actions instead of you" },
    plan: MODE_PLAN,
    auto: { label: "Skip permissions", detail: MODE_NEVER_ASKS },
  },
  gemini: {
    ask: { label: "Default", detail: MODE_BEFORE_CHANGES },
    edits: { label: "Auto edit", detail: MODE_EDITS },
    plan: MODE_PLAN,
    auto: { label: "YOLO", detail: MODE_NEVER_ASKS },
  },
};

export function modeText(
  provider: AccessProvider,
  mode: PermissionMode,
): { label: string; detail: string } {
  if (provider === "copilot") {
    const copilotModes: Partial<Record<PermissionMode, { label: string; detail: string }>> = {
      plan: MODE_PLAN,
      ask: { label: "Agent", detail: MODE_BEFORE_CHANGES },
      auto: { label: "Allow all", detail: MODE_NEVER_ASKS },
    };
    return copilotModes[mode] ?? { label: mode, detail: "" };
  }
  if (provider === "fx") {
    const fxModes: Partial<Record<PermissionMode, { label: string; detail: string }>> = {
      ask: { label: "Ask", detail: MODE_BEFORE_CHANGES },
      review: { label: "Auto", detail: "A safety check reviews actions instead of you" },
      auto: { label: "Full access", detail: MODE_NEVER_ASKS },
    };
    return fxModes[mode] ?? { label: mode, detail: "" };
  }
  if (provider === "opencode" && mode === "plan") return MODE_PLAN;
  if (provider === "opencode" && mode === "auto") return { label: "Allow all", detail: MODE_NEVER_ASKS };
  if (!isBuiltinProvider(provider)) return { label: "Ask first", detail: MODE_BEFORE_CHANGES };
  return MODE_TEXT[provider][mode] ?? { label: mode, detail: "" };
}

export interface PermissionModeDetail {
  id: PermissionMode;
  name: string;
  detail: string;
  unrestricted: boolean;
}

/** The modes a provider offers for new chats, with each CLI's own label and risk flag. */
export function offeredModeDetails(provider: AccessProvider): PermissionModeDetail[] {
  return offeredModes(provider).map((id) => {
    const { label, detail } = modeText(provider, id);
    return { id, name: label, detail, unrestricted: isUnrestricted(provider, id) };
  });
}

export const ProviderCatalogSnapshotSchema = z.object({
  attachmentSupport: z.enum(["none","images","files"]).optional(),
  displayName: z.string().optional(),
  provider: ChatSessionProviderSchema,
  enabled: z.boolean(),
  available: z.boolean(),
  binaryPath: z.string().nullable(),
  models: z.array(ModelDescriptorSchema),
  discoveredAt: z.string().datetime(),
  error: ProviderStatusErrorSchema.optional(),
  /**
   * The access modes this daemon can run the provider in. A daemon that leaves it out knows only
   * `full`, `auto`, `ask` and `plan`, and cannot move a chat to another provider.
   */
  accessModes: z.array(z.string()).optional(),
});
export type ProviderCatalogSnapshot = z.infer<typeof ProviderCatalogSnapshotSchema>;

export const SidebarWorkspaceSortSchema = z.enum(["updated", "created", "manual"]);
export type SidebarWorkspaceSort = z.infer<typeof SidebarWorkspaceSortSchema>;

export const SidebarVisibilitySchema = z.object({
  showArchived: z.boolean().default(false),
  showEmptyProjects: z.boolean().default(true),
  compactMode: z.boolean().default(false),
});
export type SidebarVisibility = z.infer<typeof SidebarVisibilitySchema>;

export const SidebarVisibilityPatchSchema = SidebarVisibilitySchema.partial();
export type SidebarVisibilityPatch = z.infer<typeof SidebarVisibilityPatchSchema>;

export const SidebarStateSchema = z.object({
  version: z.number().int().nonnegative().default(0),
  projectOrder: z.array(z.string()).default([]),
  workspaceOrderByProject: z.record(z.string(), z.array(z.string())).default({}),
  pinnedWorkspaceIds: z.array(z.string()).default([]),
  workspaceSort: SidebarWorkspaceSortSchema.default("updated"),
  visibility: SidebarVisibilitySchema.default({}),
  updatedAt: z.string().datetime().optional(),
});
export type SidebarState = z.infer<typeof SidebarStateSchema>;

export const SidebarStatePatchSchema = z.object({
  projectOrder: z.array(z.string()).optional(),
  workspaceOrderByProject: z.record(z.string(), z.array(z.string())).optional(),
  pinnedWorkspaceIds: z.array(z.string()).optional(),
  workspaceSort: SidebarWorkspaceSortSchema.optional(),
  visibility: SidebarVisibilityPatchSchema.optional(),
});
export type SidebarStatePatch = z.infer<typeof SidebarStatePatchSchema>;

export const WorkspaceStatusSchema = z.enum(["active", "needs_input", "idle", "done", "waiting", "failed"]);
export type WorkspaceStatus = z.infer<typeof WorkspaceStatusSchema>;

export const ProjectSummarySchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  path: z.string().min(1).optional(),
  createdAt: z.string().datetime().optional(),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

export const WorkspaceSummarySchema = z.object({
  id: z.string().trim().min(1),
  projectId: z.string().trim().min(1).nullable(),
  name: z.string().trim().min(1),
  branch: z.string().min(1).optional(),
  /** The chat whose agent started this one. */
  parentId: z.string().min(1).optional(),
  status: WorkspaceStatusSchema.default("idle"),
  archived: z.boolean().default(false),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type WorkspaceSummary = z.infer<typeof WorkspaceSummarySchema>;

export const SidebarCatalogSchema = z.object({
  projects: z.array(ProjectSummarySchema).default([]),
  workspaces: z.array(WorkspaceSummarySchema).default([]),
});
export type SidebarCatalog = z.infer<typeof SidebarCatalogSchema>;

export const DaemonClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("update_sidebar_state"),
    requestId: z.string().min(1).optional(),
    patch: SidebarStatePatchSchema,
  }),
  z.object({
    type: z.literal("request_sync"),
  }),
]);
export type DaemonClientMessage = z.infer<typeof DaemonClientMessageSchema>;

export const DaemonServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocolVersion: z.number().int().positive(),
    sidebarState: SidebarStateSchema,
    catalog: SidebarCatalogSchema.default({}),
  }),
  z.object({
    type: z.literal("sidebar_state_updated"),
    sidebarState: SidebarStateSchema,
  }),
  z.object({
    type: z.literal("catalog_updated"),
    catalog: SidebarCatalogSchema,
  }),
  z.object({
    type: z.literal("error"),
    requestId: z.string().min(1).optional(),
    code: z.string().min(1),
    message: z.string().min(1),
  }),
]);
export type DaemonServerMessage = z.infer<typeof DaemonServerMessageSchema>;

export const ConnectionModeSchema = z.enum(["local", "relay", "direct"]);
export type ConnectionMode = z.infer<typeof ConnectionModeSchema>;

export const ConnectionProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  mode: ConnectionModeSchema,
  url: z.string().url(),
  routeId: z.string().min(1).optional(),
  daemonPublicKey: z.string().min(1).optional(),
});
export type ConnectionProfile = z.infer<typeof ConnectionProfileSchema>;

export const NativeSessionProviderSchema = z.enum(["claude", "codex", "antigravity"]);
export type NativeSessionProvider = z.infer<typeof NativeSessionProviderSchema>;

export const NATIVE_SESSION_PROVIDERS: readonly NativeSessionProvider[] =
  NativeSessionProviderSchema.options;

export const NativeSessionSummarySchema = z.object({
  provider: NativeSessionProviderSchema,
  nativeId: z.string().min(1),
  cwd: z.string().min(1),
  title: z.string().min(1),
  firstPromptPreview: z.string().nullable().optional(),
  lastPromptPreview: z.string().nullable().optional(),
  messageCount: z.number().int().nonnegative().optional(),
  updatedAt: z.string().datetime(),
});
export type NativeSessionSummary = z.infer<typeof NativeSessionSummarySchema>;

export const NativeSessionProviderErrorSchema = z.object({
  provider: NativeSessionProviderSchema,
  message: z.string().min(1),
});
export type NativeSessionProviderError = z.infer<typeof NativeSessionProviderErrorSchema>;

export const NativeSessionCountsByProviderSchema = z.object({
  claude: z.number().int().nonnegative().default(0),
  codex: z.number().int().nonnegative().default(0),
  antigravity: z.number().int().nonnegative().default(0),
});
export type NativeSessionCountsByProvider = z.infer<
  typeof NativeSessionCountsByProviderSchema
>;

export const NativeSessionsListResponseSchema = z.object({
  sessions: z.array(NativeSessionSummarySchema),
  countsByProvider: NativeSessionCountsByProviderSchema,
  filteredAlreadyImportedCount: z.number().int().nonnegative().default(0),
  providerErrors: z.array(NativeSessionProviderErrorSchema).default([]),
});
export type NativeSessionsListResponse = z.infer<typeof NativeSessionsListResponseSchema>;

export const WorkspaceRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  cwd: z.string().min(1),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  archivedAt: z.string().datetime().optional(),
  worktree: WorkspaceWorktreeSchema.optional(),
  archiveGroup: z.object({
    sessionIds: z.array(z.string()),
    removed: z.boolean(),
    branch: z.string().nullable(),
  }).optional(),
  /** Local branch retained when the sidebar releases a clean checkout. */
  restoreBranch: z.string().min(1).optional(),
  releaseAfter: z.object({ chatId: z.string(), at: z.number() }).optional(),
  /** The original app-generated branch, until the first message claims it. */
  pendingBranch: PlaceholderBranchSchema.optional(),
  /** Opt-in OS write sandbox default inherited by chats and schedules in this workspace. */
  sandboxMode: SandboxModeSchema.optional(),
  git: WorkspaceGitSchema.optional(),
});
export type WorkspaceRecord = z.infer<typeof WorkspaceRecordSchema>;

export const TranscriptToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  status: z.enum(["done", "error", "pending"]).default("done"),
  summary: z.string().default(""),
});
export type TranscriptToolCall = z.infer<typeof TranscriptToolCallSchema>;

export const TranscriptMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  timestamp: z.string().datetime().optional(),
  toolCalls: z.array(TranscriptToolCallSchema).default([]),
});
export type TranscriptMessage = z.infer<typeof TranscriptMessageSchema>;

export const SessionTranscriptSchema = z.object({
  sessionId: z.string().min(1),
  provider: NativeSessionProviderSchema,
  nativeId: z.string().min(1),
  messages: z.array(TranscriptMessageSchema),
  truncated: z.boolean().default(false),
  totalMessages: z.number().int().nonnegative().optional(),
  extractedAt: z.string().datetime(),
});
export type SessionTranscript = z.infer<typeof SessionTranscriptSchema>;

export const ImportedSessionRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  provider: NativeSessionProviderSchema,
  nativeId: z.string().min(1),
  cwd: z.string().min(1),
  title: z.string().min(1),
  firstPromptPreview: z.string().nullable().default(null),
  lastPromptPreview: z.string().nullable().default(null),
  updatedAt: z.string().datetime(),
  importedAt: z.string().datetime(),
  archivedAt: z.string().datetime().nullable().default(null),
  messageCount: z.number().int().nonnegative().default(0),
  transcriptTruncated: z.boolean().default(false),
});
export type ImportedSessionRecord = z.infer<typeof ImportedSessionRecordSchema>;

export const ImportSessionRequestSchema = z.object({
  provider: NativeSessionProviderSchema,
  nativeId: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  newWorkspace: z.boolean().optional(),
});
export type ImportSessionRequest = z.infer<typeof ImportSessionRequestSchema>;

export const ImportAllActiveSessionsRequestSchema = z.object({
  providers: z.array(NativeSessionProviderSchema).min(1).optional(),
});
export type ImportAllActiveSessionsRequest = z.infer<
  typeof ImportAllActiveSessionsRequestSchema
>;

export const ImportFailedSessionSchema = z.object({
  provider: NativeSessionProviderSchema,
  nativeId: z.string().min(1),
  message: z.string().min(1),
});
export type ImportFailedSession = z.infer<typeof ImportFailedSessionSchema>;

export const ImportAllActiveSessionsResponseSchema = z.object({
  importedSessions: z.array(ImportedSessionRecordSchema),
  importedCount: z.number().int().nonnegative(),
  skippedAlreadyImportedCount: z.number().int().nonnegative(),
  workspacesCreated: z.number().int().nonnegative(),
  failedSessions: z.array(ImportFailedSessionSchema).default([]),
  providerErrors: z.array(NativeSessionProviderErrorSchema).default([]),
});
export type ImportAllActiveSessionsResponse = z.infer<
  typeof ImportAllActiveSessionsResponseSchema
>;

/** Largest encrypted frame the relay forwards. */
export const MAX_RELAY_WIRE_BYTES = 1024 * 1024;

export const RELAY_ROUTE_ID_PATTERN = /^rt-[a-z2-7]{52}$/;
export const DAEMON_KEY_FINGERPRINT_PATTERN = /^sha256:[a-f0-9]{64}$/;
export const PAIRING_URI_SCHEME = "gomsoon://pair";
const PAIRING_OFFER_FRAGMENT = "#offer=";

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

export function normalizeRelayWebSocketBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid relay URL");
  }
  if (parsed.protocol === "https:") {
    parsed.protocol = "wss:";
  } else if (parsed.protocol === "http:") {
    parsed.protocol = "ws:";
  } else if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
    throw new Error("Relay URL must use https:// or wss:// (http:// or ws:// allowed on localhost)");
  }
  if (!parsed.hostname) {
    throw new Error("Relay URL must include a hostname");
  }
  if (parsed.protocol === "ws:" && !isLoopbackHost(parsed.hostname)) {
    throw new Error("Relay URL must use wss:// or https:// for non-loopback hosts");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Relay URL must not include userinfo credentials");
  }
  if (parsed.pathname === "/" || parsed.pathname === "") {
    parsed.pathname = "/relay";
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

/** The hosted relay, used when no self-hosted relay address is saved. */
export const DEFAULT_RELAY_URL = "wss://relay.gomsoon.com/relay";

export const RelayUrlSchema = z
  .string()
  .min(1)
  .refine(
    (value) => {
      try {
        normalizeRelayWebSocketBaseUrl(value);
        return true;
      } catch {
        return false;
      }
    },
    { message: "Relay URL must be a valid wss:// or https:// URL (ws:// allowed on localhost only)" },
  );

/** The MCP server with tools for working with other agents, given to every agent Gomsoon starts. */
export const AgentToolsConfigSchema = z.object({
  enabled: z.boolean().default(true),
});

/** What the Mac notifies about. */
export const NotificationPreferencesSchema = z.object({
  /** Off silences everything below. */
  enabled: z.boolean().default(true),
  finished: z.boolean().default(false),
  failed: z.boolean().default(true),
  permission: z.boolean().default(true),
  /** Messages that agents write themselves with `notify_user`. */
  agentMessages: z.boolean().default(true),
  /** Messages that plugins send. */
  pluginMessages: z.boolean().default(true),
});
export type NotificationPreferences = z.infer<typeof NotificationPreferencesSchema>;

/**
 * Takes the encrypted notifications of every Mac, also of those that use a relay of their own: only
 * the project the phone app was built with can wake the phone.
 */
export const HOSTED_PUSH_URL = "https://relay.gomsoon.com/push";

/** Where and how a paired phone gets notifications while the app is closed. */
export const PushRegistrationSchema = z.object({
  /** The phone's address at the push service. */
  token: z.string().regex(/^[A-Za-z0-9_:-]{16,1024}$/),
  /** The AES-256 key the phone made for this Mac, in base64. */
  key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
});
export type PushRegistration = z.infer<typeof PushRegistrationSchema>;

/** What a paired phone notifies about. */
export const PhoneNotificationPreferencesSchema = NotificationPreferencesSchema.extend({
  /** Skip alerts on this phone while the user is actively using the Mac. */
  onlyWhenAway: z.boolean().default(true),
});
export type PhoneNotificationPreferences = z.infer<typeof PhoneNotificationPreferencesSchema>;

/** A phone's own choices. `enabled` turns on with a registration and off without one. */
export const PushPreferencesPatchSchema = PhoneNotificationPreferencesSchema.omit({ enabled: true })
  .partial()
  .strict();
export type PushPreferencesPatch = Partial<Omit<PhoneNotificationPreferences, "enabled">>;

/** A paired phone's notification summary shown on the local Mac settings page. */
export const PairedPhoneNotificationSchema = z.object({
  deviceId: z.string().min(1),
  name: z.string().min(1).max(128),
  preferences: PhoneNotificationPreferencesSchema,
});
export type PairedPhoneNotification = z.infer<typeof PairedPhoneNotificationSchema>;

/** What the Mac encrypts for a phone. */
export type PushPayload =
  | {
      type: "show";
      id: string;
      kind: string;
      title: string;
      body: string;
      /** When it happened, in milliseconds since 1970. */
      at: number;
      target?: NotificationTarget;
    }
  /** The user has seen these elsewhere. */
  | { type: "dismiss"; ids: string[] }
  /** The Mac no longer knows this phone. */
  | { type: "unpair" };

/** Local desktop only. No invitation link or verification code travels with a click. */
export type TeamApprovalTarget =
  | { share: string; invite: string; device: string }
  | { share: string; run: string; origin: string };

/** What opens when the user picks a notification. */
export type NotificationTarget =
  | { type: "chat"; chatId: string }
  | { type: "schedule"; scheduleId: string };

/** Whether a notification reached the user, as far as the system says. */
export type NotificationDelivery = { sent: true } | { sent: false; reason: string };

export const DaemonConfigSchema = z.object({
  port: z.number().int().min(0).max(65535).default(7420),
  host: z.string().default("127.0.0.1"),
  appendSystemPrompt: z.string().default(""),
  relayUrl: RelayUrlSchema.optional(),
  providerEnv: z
    .record(ChatSessionProviderSchema, z.record(z.string(), z.string()))
    .default({}),
  providers: z.record(ChatSessionProviderSchema, ProviderConfigSchema).default({}),
  agentProfiles: z.array(AgentProfileSchema).default([]),
  resumeOnStartup: z.boolean().optional(),
  catalogRefreshTimeoutMs: z.number().int().positive().default(15_000),
  agentTools: AgentToolsConfigSchema.default({}),
  notifications: NotificationPreferencesSchema.default({}),
  safety: HostSafetyConfigSchema.default({}),
});
export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;

export const PermissionDecisionSchema = z.enum([
  "allow_once",
  "allow_session",
  "deny",
]);
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

export const CreateWorkspaceRequestSchema = z.object({
  cwd: z.string().trim().min(1),
  name: z.string().trim().min(1).max(140).optional(),
});
export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequestSchema>;

export const ChatTitleSchema = z.string().trim().min(1).max(160);

export const CreateChatSessionRequestSchema = z.object({
  newWorktreeOnSend: z.literal(true).optional(),
  /** Explicit null starts a private draft. Omission is still invalid. */
  workspaceId: z.string().min(1).nullable(),
  provider: ChatSessionProviderSchema,
  title: ChatTitleSchema.optional(),
  model: z.string().trim().min(1).optional(),
  reasoningEffort: z.string().trim().min(1).optional(),
  /** Left out starts in the mode the provider's CLI starts in. */
  mode: PermissionModeSchema.optional(),
  /** Explicit per-chat OS write sandbox override; null/omitted inherits the workspace default. */
  sandboxMode: SandboxModeSchema.nullable().optional(),
});
export type CreateChatSessionRequest = z.infer<typeof CreateChatSessionRequestSchema>;

export const DeleteChatRequestSchema = z.strictObject({ trash: z.boolean().default(false) });
export const DeleteChatResultSchema = z.object({
  outcome: z.enum(["kept", "protected", "trashed", "unavailable"]),
});
export type DeleteChatResult = z.infer<typeof DeleteChatResultSchema>;

/** Pass the destination workspace ID, or null to unassign and keep the last execution workspace. */
export const MoveChatSessionRequestSchema = z.strictObject({
  projectId: z.string().trim().min(1).nullable(),
  revision: z.number().int().nonnegative(),
});
export type MoveChatSessionRequest = z.infer<typeof MoveChatSessionRequestSchema>;

export const RenameChatSessionRequestSchema = z.strictObject({
  title: ChatTitleSchema,
});
export type RenameChatSessionRequest = z.infer<typeof RenameChatSessionRequestSchema>;

export const ActivityDisplaySchema = z.enum(["compact", "balanced", "detailed"]);
export type ActivityDisplay = z.infer<typeof ActivityDisplaySchema>;

export const FollowUpSettingsSchema = z.object({
  behavior: z.enum(["steer", "queue"]),
  sendKey: z.enum(["enter", "modEnter"]),
  activityDisplay: ActivityDisplaySchema.optional(),
});
/** Read-tolerant variant so newer activityDisplay modes never break older clients or saved sessions. */
export const StoredFollowUpSettingsSchema = z.object({
  behavior: z.enum(["steer", "queue"]),
  sendKey: z.enum(["enter", "modEnter"]),
  activityDisplay: ActivityDisplaySchema.optional().catch(undefined),
});
export const FollowUpActionSchema = z.discriminatedUnion("action", [
  FollowUpSettingsSchema.extend({ action: z.literal("settings") }),
  z.object({ action: z.literal("resume") }),
  z.object({ action: z.literal("edit"), id: z.string(), prompt: z.string().trim() }),
  z.object({ action: z.literal("delete"), id: z.string() }),
]);
export type FollowUpAction = z.infer<typeof FollowUpActionSchema>;
const sendTurnFields = z.object({
  confirmedCommand: z.string().uuid().optional(),
  behavior: z.enum(["steer", "queue"]).optional(),
  /** Only for a repository draft. Reject a choice made before a move or another first send. */
  firstFolder: z.object({
    workspaceId: z.string().min(1),
    target: z.enum(["worktree", "main"]),
  }).optional(),
  /** May be empty when the message carries attachments. */
  prompt: z.string().trim(),
  attachmentIds: z.array(AttachmentIdSchema).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
  /** Moves the chat to another provider, which reads the conversation so far before it answers. */
  provider: ChatSessionProviderSchema.optional(),
  /**
   * What the sender saw the chat run on. The message is refused when another device has moved the
   * chat since, or, for a message that moves it, changed its mode.
   */
  seen: z.object({ provider: ChatSessionProviderSchema, mode: PermissionModeSchema }).optional(),
  mode: PermissionModeSchema.optional(),
  /** Explicit per-chat OS write sandbox override; null inherits the workspace default. */
  sandboxMode: SandboxModeSchema.nullable().optional(),
  /** Left out keeps the chat's model; null goes back to the CLI default. */
  model: z.string().trim().min(1).nullable().optional(),
  speed: SpeedId.nullable().optional(),
  /** Left out keeps the chat's effort while the model stays; null goes back to the CLI default. */
  reasoningEffort: z.string().trim().min(1).nullable().optional(),
  /** Same ID on a retry returns the turn that is already recorded instead of starting another. */
  clientRequestId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{16,64}$/)
    .optional(),
});
export const SendTurnRequestSchema = sendTurnFields.refine(
  (request) => request.prompt.length > 0 || (request.attachmentIds?.length ?? 0) > 0,
  { message: "A message needs text or an attachment" },
);
export type SendTurnRequest = z.infer<typeof SendTurnRequestSchema>;

const contextLimit = z.number().int().positive().safe();
export const ContextUsageSchema = z.object({
  id: z.string().min(1),
  used: z.number().int().nonnegative().safe(),
  window: contextLimit,
  choices: z.array(contextLimit).max(12),
  compact: z.boolean(),
  categories: z.array(z.object({ name: z.string().max(64), tokens: contextLimit })).max(24).optional(),
  // The reported window may differ from the next launch's saved setting.
  applied: contextLimit.nullable().optional(),
  autoWindow: contextLimit.optional(),
  threshold: contextLimit.optional(),
  sourceModel: z.string().min(1).max(256).optional(),
});
export type ContextUsage = z.infer<typeof ContextUsageSchema>;

/** Changes a chat's settings without sending a message. The next turn uses them. */
export const UpdateChatSettingsRequestSchema = sendTurnFields
  .pick({ mode: true, model: true, reasoningEffort: true, speed: true, sandboxMode: true })
  .extend({
    contextChange: z.object({
      id: z.string().min(1),
      value: z.union([contextLimit, z.literal("compact"), z.null()]),
    }).optional(),
  })
  .refine((r) => !r.contextChange || Object.keys(r).length === 1, "Change context separately")
  .refine(
    (request) => Object.values(request).some((value) => value !== undefined),
    { message: "Nothing to change" },
  );
export type UpdateChatSettingsRequest = z.infer<typeof UpdateChatSettingsRequestSchema>;

export const CancelTurnRequestSchema = z.object({
  /** Cancel only this turn, so a late request cannot stop a newer one. */
  turnId: z.string().min(1).optional(),
});
export type CancelTurnRequest = z.infer<typeof CancelTurnRequestSchema>;

export const RespondPermissionRequestSchema = z.object({
  confirmedForm: z.boolean().optional(),
  decision: PermissionDecisionSchema,
});
export type RespondPermissionRequest = z.infer<typeof RespondPermissionRequestSchema>;

export const ChatToolKindSchema = z.enum([
  "command",
  "read",
  "edit",
  "search",
  "subagent",
  "plan",
  "other",
]);
export type ChatToolKind = z.infer<typeof ChatToolKindSchema>;

export const ChatToolCallSchema = z.object({
  /** UTF-16 length of the assistant text when this call first appeared. */
  textOffset: z.number().int().nonnegative().optional(),
  id: z.string().min(1),
  name: z.string().min(1),
  kind: ChatToolKindSchema.optional(),
  status: z.enum(["pending", "running", "done", "error"]).default("running"),
  summary: z.string().default(""),
  input: z.string().optional(),
  output: z.string().optional(),
  mcpServer: z.string().optional(),
  mcpTool: z.string().optional(),
  pluginDisplay: z
    .object({
      title: z.string().optional(),
      summary: z.string().optional(),
      badge: z.string().optional(),
      collapsed: z.boolean().optional(),
      hidden: z.boolean().optional(),
    })
    .optional(),
});
export type ChatToolCall = z.infer<typeof ChatToolCallSchema>;

export const ChatThoughtSchema = z.object({
  /** UTF-16 length of the assistant text when this thought block started. */
  textOffset: z.number().int().nonnegative().optional(),
  id: z.string().min(1),
  text: z.string(),
  done: z.boolean().optional(),
  startedAt: z.string().datetime().optional(),
  endedAt: z.string().datetime().optional(),
});
export type ChatThought = z.infer<typeof ChatThoughtSchema>;

export const ChatPlanEntrySchema = z.object({
  content: z.string(),
  status: z.enum(["pending", "in_progress", "completed", "failed", "skipped"]).default("pending"),
  priority: z.string().optional(),
});
export type ChatPlanEntry = z.infer<typeof ChatPlanEntrySchema>;

export const ChatPlanSchema = z.object({
  /** UTF-16 length of the assistant text when this plan first appeared. */
  textOffset: z.number().int().nonnegative().optional(),
  entries: z.array(ChatPlanEntrySchema),
});
export type ChatPlan = z.infer<typeof ChatPlanSchema>;

export const SessionPlanReviewStatusSchema = z.enum([
  "pending",
  "approved",
  "revision_requested",
]);
export type SessionPlanReviewStatus = z.infer<typeof SessionPlanReviewStatusSchema>;

export const SessionGoalStateSchema = z.object({
  /** Short summary shown in the compact collapsible goal bar. */
  goal: z.string().min(1).max(300).optional(),
  /** Optional structured plan document shown in the Plan Review drawer. */
  planDocument: z.string().max(16_000).optional(),
  /** Persistent checklist steps that survive turn boundaries, reloads, and provider switches. */
  steps: z.array(ChatPlanEntrySchema).default([]),
  /** Review status of the current plan. */
  reviewStatus: SessionPlanReviewStatusSchema.default("pending"),
  /** Optional note recorded with the latest revision request or approval. */
  reviewNote: z.string().max(2_000).optional(),
  /** Whether the agent or user last updated the session goal/plan. */
  updatedBy: z.enum(["agent", "user"]).default("agent"),
  updatedAt: z.string().datetime(),
});
export type SessionGoalState = z.infer<typeof SessionGoalStateSchema>;

export const UpdateSessionGoalRequestSchema = z.object({
  /** When true, clears the entire session goal and plan. */
  clear: z.boolean().optional(),
  goal: z.string().max(300).nullable().optional(),
  planDocument: z.string().max(16_000).nullable().optional(),
  steps: z.array(ChatPlanEntrySchema).optional(),
  reviewStatus: SessionPlanReviewStatusSchema.optional(),
  reviewNote: z.string().max(2_000).nullable().optional(),
});
export type UpdateSessionGoalRequest = z.infer<typeof UpdateSessionGoalRequestSchema>;

export const RewindChatRequestSchema = z.union([
  z.object({ messageId: z.string().min(1), revision: z.number().int().nonnegative() }).strict(),
  z.object({ undoToken: z.string().uuid(), revision: z.number().int().nonnegative() }).strict(),
]);
export type RewindChatRequest = z.infer<typeof RewindChatRequestSchema>;

const GitCommitSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const ForkPreviewSchema = z.object({
  kind: z.enum(["git", "copy"]),
  commit: GitCommitSchema.optional(),
  fallback: z.boolean(),
  bytes: z.number().int().nonnegative().optional(),
  excluded: z.number().int().nonnegative().optional(),
});
export type ForkPreview = z.infer<typeof ForkPreviewSchema>;
export const ForkMessageSchema = z.object({ messageId: z.string().min(1) });
export const ForkRequestSchema = ForkMessageSchema.extend({
  requestId: z.string().uuid(),
  preview: ForkPreviewSchema,
});
export type ForkRequest = z.infer<typeof ForkRequestSchema>;

export const ChatMessageSchema = z.object({
  forkCommit: GitCommitSchema.optional(),
  /** Position in the original, untrimmed reply when this follow-up entered the turn. */
  steerAt: z.object({
    replyId: z.string().min(1),
    text: z.number().int().nonnegative(),
    tools: z.number().int().nonnegative(),
    lastThoughtId: z.string().optional(),
    openBlock: z.boolean().optional(),
  }).optional(),
  rewind: z.enum(["conversation", "both"]).optional(),
  id: z.string().min(1),
  role: z.enum(["user", "assistant", "system"]),
  text: z.string(),
  timestamp: z.string().datetime(),
  startedAt: z.string().datetime().optional(),
  endedAt: z.string().datetime().optional(),
  streaming: z.boolean().default(false),
  /** Who wrote a reply. Missing in older chats, where it is the chat's own provider. */
  provider: ChatSessionProviderSchema.optional(),
  toolCalls: z.array(ChatToolCallSchema).default([]),
  thoughts: z.array(ChatThoughtSchema).optional(),
  plan: ChatPlanSchema.optional(),
  attachments: z.array(ChatAttachmentSchema).optional(),
  /** The daemon stopped before this reply was finished. */
  interrupted: z.boolean().optional(),
  /** The text is the daemon's own account of a failed turn, not a reply. */
  hostError: z.boolean().optional(),
  /** What a paired device was not sent of the start of a long message. */
  omitted: z
    .object({
      textChars: z.number().int().nonnegative(),
      toolCalls: z.number().int().nonnegative(),
    })
    .optional(),
  /** Set on a `system` line that a plugin left in the chat. */
  plugin: z.object({ id: z.string(), name: z.string() }).optional(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const PermissionRequestSchema = z.object({
  /** A one-time form for the user, never a reusable tool grant. */
  confirmation: z.object({ message: z.string(), question: z.string() }).optional(),
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  toolName: z.string().min(1),
  summary: z.string().min(1),
  command: z.string().optional(),
  input: z.string().optional(),
  cwd: z.string().optional(),
  createdAt: z.string().datetime(),
  status: z.enum(["pending", "resolved"]).default("pending"),
  decision: PermissionDecisionSchema.optional(),
  pluginNotes: z
    .array(
      z.object({
        pluginId: z.string().min(1),
        pluginName: z.string().min(1),
        note: z.string().min(1),
      }),
    )
    .optional(),
});
export type PermissionRequest = z.infer<typeof PermissionRequestSchema>;

export const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export const AccountIdSchema = z
  .string()
  .regex(
    ACCOUNT_ID_PATTERN,
    "Account ID must start with an alphanumeric character and contain only letters, digits, '-' or '_'",
  );
export type AccountId = z.infer<typeof AccountIdSchema>;

export const ChatSessionStatusSchema = z.enum([
  "idle",
  "running",
  "waiting_permission",
  "waiting_for_quota",
  "error",
]);
export type ChatSessionStatus = z.infer<typeof ChatSessionStatusSchema>;

export const AccountSwitchReasonSchema = z.enum(["quota_exhausted", "auth_expired"]);
export type AccountSwitchReason = z.infer<typeof AccountSwitchReasonSchema>;

export const ContinuityModeSchema = z.enum(["native_resume", "context_handoff"]);
export type ContinuityMode = z.infer<typeof ContinuityModeSchema>;

export const QuotaWaitCancelReasonSchema = z.enum([
  "user_cancel",
  "new_message",
  "daemon_restart",
]);
export type QuotaWaitCancelReason = z.infer<typeof QuotaWaitCancelReasonSchema>;

export const ChatQuotaWaitStateSchema = z.object({
  waitToken: z.string().min(1),
  turnId: z.string().min(1),
  provider: ChatSessionProviderSchema,
  /** Left out for paired devices, along with the name of the account. */
  targetAccountId: AccountIdSchema.optional(),
  targetAccountLabel: z.string().min(1),
  resumeAt: z.string().datetime(),
  startedAt: z.string().datetime(),
});
export type ChatQuotaWaitState = z.infer<typeof ChatQuotaWaitStateSchema>;

export const AccountSwitchedNoticeSchema = z.object({
  id: z.string().min(1),
  turnId: z.string().min(1),
  provider: ProviderIdSchema,
  fromAccountId: AccountIdSchema,
  fromAccountLabel: z.string().min(1),
  toAccountId: AccountIdSchema,
  toAccountLabel: z.string().min(1),
  reason: AccountSwitchReasonSchema,
  continuityMode: ContinuityModeSchema,
  timestamp: z.string().datetime(),
});
export type AccountSwitchedNotice = z.infer<typeof AccountSwitchedNoticeSchema>;

export const AccountSwitchedWsEventSchema = z.object({
  type: z.literal("account_switched"),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  provider: ProviderIdSchema,
  fromAccountId: AccountIdSchema,
  fromAccountLabel: z.string().min(1),
  toAccountId: AccountIdSchema,
  toAccountLabel: z.string().min(1),
  reason: AccountSwitchReasonSchema,
  continuityMode: ContinuityModeSchema,
  timestamp: z.string().datetime(),
  revision: z.number().int().nonnegative(),
});
export type AccountSwitchedWsEvent = z.infer<typeof AccountSwitchedWsEventSchema>;

export const QuotaWaitStartedWsEventSchema = z.object({
  type: z.literal("quota_wait_started"),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  provider: ChatSessionProviderSchema,
  targetAccountId: AccountIdSchema,
  targetAccountLabel: z.string().min(1),
  resumeAt: z.string().datetime(),
  waitToken: z.string().min(1),
  revision: z.number().int().nonnegative(),
});
export type QuotaWaitStartedWsEvent = z.infer<typeof QuotaWaitStartedWsEventSchema>;

export const QuotaWaitCancelledWsEventSchema = z.object({
  type: z.literal("quota_wait_cancelled"),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  waitToken: z.string().min(1),
  reason: QuotaWaitCancelReasonSchema,
  revision: z.number().int().nonnegative(),
});
export type QuotaWaitCancelledWsEvent = z.infer<typeof QuotaWaitCancelledWsEventSchema>;

export const QuotaWaitResumedWsEventSchema = z.object({
  type: z.literal("quota_wait_resumed"),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  waitToken: z.string().min(1),
  accountId: AccountIdSchema,
  accountLabel: z.string().min(1),
  revision: z.number().int().nonnegative(),
});
export type QuotaWaitResumedWsEvent = z.infer<typeof QuotaWaitResumedWsEventSchema>;

export const PRIVATE_WORKSPACE_PREFIX = "private-";

export function privateWorkspaceId(sessionId: string) {
  return PRIVATE_WORKSPACE_PREFIX + sessionId;
}

export const OriginalChatFolderSchema = z.object({
  sessionId: z.string().min(1),
  path: z.string().min(1),
  device: z.string().min(1),
  inode: z.string().min(1),
  birth: z.string().min(1),
});

export const SideChatOriginSchema = z.object({
  parentSessionId: z.string().min(1),
  messageId: z.string().min(1).optional(),
  quote: z.string().min(1),
  contextMessageCount: z.number().int().nonnegative(),
  teamTree: z.string().min(1).optional(),
  teamChat: z.string().min(1).optional(),
});
export type SideChatOrigin = z.infer<typeof SideChatOriginSchema>;

export const OpenSideChatRequestSchema = z.object({
  quote: z.string().trim().min(1),
  messageId: z.string().min(1).optional(),
});
export type OpenSideChatRequest = z.infer<typeof OpenSideChatRequestSchema>;

export const ChatSessionStateSchema = z.object({
  forkedFrom: ForkMessageSchema.extend({
    sessionId: z.string(), title: z.string(), requestId: z.string().uuid(),
  }).optional(),
  sideChat: SideChatOriginSchema.optional(),
  contextUsage: ContextUsageSchema.optional(),
  contextLimit: contextLimit.nullable().optional(),
  followUpSettings: StoredFollowUpSettingsSchema.optional(),
  queue: z.array(sendTurnFields.extend({ id: z.string() })).optional(),
  queuePaused: z.boolean().optional(),
  pendingSteers: z.array(z.string()).optional(),
  deliveryUnknown: z.boolean().optional(),
  followUpReceipts: z.array(z.string()).optional(),
  undoRewind: z.string().uuid().optional(),
  newWorktreeOnSend: z.literal(true).optional(),
  restartRecovery: z.enum(["automatic", "manual", "queued"]).optional(),
  sessionId: z.string().min(1),
  workspaceId: z.string().min(1),
  /** Missing in legacy records. Null explicitly means unassigned. */
  projectId: z.string().min(1).nullable().optional(),
  originalFolder: OriginalChatFolderSchema.optional(),
  createdAt: z.string().datetime().optional(),
  /** Still awaiting the first successful turn in a moved chat's new directory. */
  pendingDirectoryChange: z.literal(true).optional(),
  /** The chat moved to another provider, which has not finished a reply since. */
  pendingProviderHandoff: z.literal(true).optional(),
  provider: ChatSessionProviderSchema,
  /** Host fingerprints for registered providers used by this chat or its queue. */
  acpModelOption: z.string().optional(),
  commandVersions: z.record(ChatSessionProviderSchema, z.string().uuid()).optional(),
  providerSources: z.record(ChatSessionProviderSchema, z.string().length(64)).optional(),
  nativeId: z.string().min(1).nullable().optional(),
  /** The account a turn's error is about. Like every account field, it stays on the Mac. */
  errorAccountLabel: z.string().optional(),
  activeAccountId: AccountIdSchema.nullable().optional(),
  nativeAccountId: AccountIdSchema.nullable().optional(),
  title: z.string().min(1),
  titleSource: z.enum(["prompt", "generated", "manual", "ticket", "provider"]).optional(),
  /** Optional persistent session-level goal summary and cross-turn plan document. */
  sessionGoal: SessionGoalStateSchema.optional(),
  cwd: z.string(),
  model: z.string().min(1).optional(),
  mode: PermissionModeSchema.default("auto"),
  /** Explicit per-chat OS write sandbox override; null/omitted inherits workspace default. */
  sandboxMode: SandboxModeSchema.nullable().optional(),
  speed: SpeedId.optional(),
  speedNotice: z.string().optional(),
  /** Effort of the latest turn, reused for turns that another agent starts. */
  reasoningEffort: z.string().min(1).optional(),
  /** The chat whose agent started this one. */
  parentSessionId: z.string().min(1).optional(),
  /** Archived chats leave the lists but keep their transcript. */
  archivedAt: z.string().datetime().optional(),
  /** Result of the last turn, shared by the sidebar on all devices. */
  sidebarOutcome: z.enum(["done", "needs_input", "waiting", "failed"]).optional(),
  status: ChatSessionStatusSchema.default("idle"),
  revision: z.number().int().nonnegative().default(0),
  activeTurnId: z.string().min(1).nullable().optional(),
  pendingPermissions: z.array(PermissionRequestSchema).default([]),
  loopPause: LoopPauseStateSchema.nullable().optional(),
  quotaWait: ChatQuotaWaitStateSchema.nullable().optional(),
  accountSwitches: z.array(AccountSwitchedNoticeSchema).optional(),
  messages: z.array(ChatMessageSchema).default([]),
  importedAt: z.string().datetime().optional(),
  transcriptTruncated: z.boolean().default(false),
  /** Set for paired devices: the daemon has more of this chat before `messages`. */
  hasOlderMessages: z.boolean().optional(),
  error: z.string().nullable().optional(),
  updatedAt: z.string().datetime(),
}).refine(s => s.cwd.length > 0 || (
  s.projectId === null && s.workspaceId === privateWorkspaceId(s.sessionId) && !s.originalFolder
), { message: "Only a private draft may lack a working directory" });
export type ChatSessionState = z.infer<typeof ChatSessionStateSchema>;

/**
 * The part of a chat right before the messages a paired device has. When the device has only the
 * end of a message, the last one here carries the same ID and what comes before that end.
 */
export const OlderChatMessagesSchema = z.object({
  messages: z.array(ChatMessageSchema),
  hasOlderMessages: z.boolean(),
  /** Whether the daemon itself lacks the start of the chat, as for a long imported one. */
  transcriptTruncated: z.boolean(),
});
export type OlderChatMessages = z.infer<typeof OlderChatMessagesSchema>;

export const GitDiffScopeSchema = z.enum(["uncommitted", "branch"]);
export type GitDiffScope = z.infer<typeof GitDiffScopeSchema>;

export const GitDiffFileStatusSchema = z.enum([
  "added",
  "modified",
  "deleted",
  "renamed",
  "untracked",
]);
export type GitDiffFileStatus = z.infer<typeof GitDiffFileStatusSchema>;

export const GitDiffFileSchema = z.object({
  path: z.string().min(1),
  oldPath: z.string().min(1).optional(),
  status: GitDiffFileStatusSchema,
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  binary: z.boolean().default(false),
  truncated: z.boolean().default(false),
  patch: z.string(),
});
export type GitDiffFile = z.infer<typeof GitDiffFileSchema>;

export const WorkspaceDiffResponseSchema = z.object({
  workspaceId: z.string().min(1),
  cwd: z.string().min(1),
  isGitRepo: z.boolean(),
  scope: GitDiffScopeSchema,
  branch: z.string().nullable().optional(),
  baseRef: z.string().nullable().optional(),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
  truncated: z.boolean().default(false),
  files: z.array(GitDiffFileSchema),
  generatedAt: z.string().datetime(),
});
export type WorkspaceDiffResponse = z.infer<typeof WorkspaceDiffResponseSchema>;

export const CreateTerminalRequestSchema = z.object({
  sessionId: z.string().min(1).optional(),
  workspaceId: z.string().min(1),
  cols: z.number().int().min(20).max(400).default(80),
  rows: z.number().int().min(5).max(160).default(24),
});
export type CreateTerminalRequest = z.infer<typeof CreateTerminalRequestSchema>;

export const TerminalSessionSummarySchema = z.object({
  sessionId: z.string().min(1).optional(),
  purpose: z.literal("setup").optional(),
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  cwd: z.string().min(1),
  shell: z.string().min(1),
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
  status: z.enum(["running", "exited"]),
  exitCode: z.number().int().nullable().optional(),
  createdAt: z.string().datetime(),
});
export type TerminalSessionSummary = z.infer<typeof TerminalSessionSummarySchema>;

export const WsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("terminal_attach"),
    terminalId: z.string().min(1),
  }),
  z.object({
    type: z.literal("terminal_detach"),
    terminalId: z.string().min(1),
  }),
  z.object({
    type: z.literal("terminal_input"),
    terminalId: z.string().min(1),
    data: z.string().max(65_536),
  }),
  z.object({
    type: z.literal("terminal_resize"),
    terminalId: z.string().min(1),
    cols: z.number().int().min(20).max(400),
    rows: z.number().int().min(5).max(160),
    /**
     * A terminal has one size, that of the client in use. `true` makes this client that one;
     * `false` only sets the size if no other client is. Left out by older clients, which take it.
     */
    claim: z.boolean().optional(),
  }),
  /** The chat this client has in front of the user right now, so it is not notified about. */
  z.object({
    type: z.literal("client_presence"),
    chatId: z.string().min(1).max(200).nullable(),
  }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

export const SENSITIVE_ENV_KEY_PATTERN =
  /^(?!SSH_AUTH_SOCK$).*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL)/i;

// Matches URL userinfo (user:pass@, :pass@, token@), Bearer/Basic headers, and common secret token prefixes.
const SENSITIVE_ENV_VALUE_PATTERNS: readonly RegExp[] = [
  /:\/\/[^/\s@]+@/,
  /\b(?:Bearer|Basic)\s+\S+/i,
  /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})/,
];

export function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_ENV_KEY_PATTERN.test(key);
}

export function isSensitiveEnvEntry(key: string, value?: string | null): boolean {
  if (isSensitiveEnvKey(key)) return true;
  if (typeof value === "string" && SENSITIVE_ENV_VALUE_PATTERNS.some((re) => re.test(value))) {
    return true;
  }
  return false;
}

export const RedactedProviderEnvEntrySchema = z.object({
  key: z.string().min(1),
  value: z.string().nullable(),
  sensitive: z.boolean(),
  masked: z.boolean(),
});
export type RedactedProviderEnvEntry = z.infer<typeof RedactedProviderEnvEntrySchema>;

export const RedactedProviderConfigSchema = z.object({
  command: ProviderCommandOverrideSchema.optional(),
  env: z.array(RedactedProviderEnvEntrySchema).default([]),
  unsetEnv: z.array(z.string().min(1)).default([]),
  enabled: z.boolean().default(true),
  models: z.array(ProviderProfileModelSchema).optional(),
  additionalModels: z.array(ProviderProfileModelSchema).default([]),
});
export type RedactedProviderConfig = z.infer<typeof RedactedProviderConfigSchema>;

export const RedactedDaemonConfigSchema = z.object({
  port: z.number().int().min(0).max(65535),
  host: z.string().min(1),
  appendSystemPrompt: z.string(),
  relayUrl: RelayUrlSchema.optional(),
  providers: z.record(ChatSessionProviderSchema, RedactedProviderConfigSchema).default({}),
  agentProfiles: z.array(AgentProfileSchema).default([]),
  resumeOnStartup: z.boolean().optional(),
  catalogRefreshTimeoutMs: z.number().int().positive(),
  agentTools: AgentToolsConfigSchema.default({}),
  notifications: NotificationPreferencesSchema.default({}),
  safety: HostSafetyConfigSchema.default({}),
});
export type RedactedDaemonConfig = z.infer<typeof RedactedDaemonConfigSchema>;

export const ProviderConfigPatchSchema = z.object({
  command: ProviderCommandOverrideSchema.nullable().optional(),
  env: z.record(z.string().min(1), z.string().nullable()).optional(),
  unsetEnv: z.array(z.string().min(1)).optional(),
  enabled: z.boolean().optional(),
  additionalModels: z.array(ProviderProfileModelSchema).optional(),
});
export type ProviderConfigPatch = z.infer<typeof ProviderConfigPatchSchema>;

export const DaemonConfigPatchSchema = z.object({
  port: z.number().int().min(0).max(65535).optional(),
  agentTools: z.object({ enabled: z.boolean() }).optional(),
  notifications: NotificationPreferencesSchema.partial().optional(),
  safety: HostSafetyConfigPatchSchema.optional(),
  host: z.string().trim().min(1).optional(),
  appendSystemPrompt: z.string().optional(),
  relayUrl: RelayUrlSchema.nullable().optional(),
  resumeOnStartup: z.boolean().optional(),
  catalogRefreshTimeoutMs: z.number().int().positive().optional(),
  providers: z.record(ChatSessionProviderSchema, ProviderConfigPatchSchema).optional(),
});
export type DaemonConfigPatch = z.infer<typeof DaemonConfigPatchSchema>;

export const RevealEnvRequestSchema = z.object({
  provider: ChatSessionProviderSchema,
  key: z.string().min(1),
});
export type RevealEnvRequest = z.infer<typeof RevealEnvRequestSchema>;

export const AccountKindSchema = z.enum(["default_cli", "isolated"]);
export type AccountKind = z.infer<typeof AccountKindSchema>;

export const AccountStatusSchema = z.enum([
  "ready",
  "cooldown",
  "reauth_required",
  "authenticating",
]);
export type AccountStatus = z.infer<typeof AccountStatusSchema>;

export const ProviderAccountSchema = z.object({
  id: AccountIdSchema,
  provider: ProviderIdSchema,
  label: z.string().trim().min(1).max(100),
  kind: AccountKindSchema,
  enabled: z.boolean().default(true),
  status: AccountStatusSchema.default("ready"),
  cooldownUntil: z.string().datetime().nullable().default(null),
  lastError: z.string().nullable().default(null),
  accountHint: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ProviderAccount = z.infer<typeof ProviderAccountSchema>;

export const ProviderAccountPolicySchema = z.object({
  autoFallbackEnabled: z.boolean().default(true),
  waitOnAllExhaustedEnabled: z.boolean().default(true),
  prioritizeEarliestWeeklyReset: z.boolean().default(false),
});
export type ProviderAccountPolicy = z.infer<typeof ProviderAccountPolicySchema>;

export const WEEKLY_RESET_PERIOD_MINUTES = 10080;

export function providerSupportsWeeklyReset(provider: ProviderId): boolean {
  return provider === "antigravity" || provider === "claude" || provider === "codex";
}

export interface WeeklyResetWindowLike {
  periodMinutes: number | null;
  resetsAt: number | null;
  remaining: number;
}

export interface AccountWeeklyResetSummary {
  resetsAt: number | null;
  exhausted: boolean;
}

export function extractAccountWeeklyReset(
  windows: readonly WeeklyResetWindowLike[],
  nowMs: number,
): AccountWeeklyResetSummary {
  const weeklyWindows = windows.filter((w) => w.periodMinutes === WEEKLY_RESET_PERIOD_MINUTES);
  const activeFuture = weeklyWindows.filter((w) => w.resetsAt !== null && w.resetsAt > nowMs);
  if (activeFuture.length === 0) {
    return { resetsAt: null, exhausted: false };
  }
  const hasElapsedReset = weeklyWindows.some((w) => w.resetsAt !== null && w.resetsAt <= nowMs);
  const nonExhaustedFuture = activeFuture.filter((w) => w.remaining > 0);
  if (nonExhaustedFuture.length > 0) {
    const earliestResetsAt = Math.min(...nonExhaustedFuture.map((w) => w.resetsAt!));
    return { resetsAt: earliestResetsAt, exhausted: false };
  }
  const earliestResetsAt = Math.min(...activeFuture.map((w) => w.resetsAt!));
  const hasUnknownWithQuota = weeklyWindows.some((w) => w.resetsAt === null && w.remaining > 0);
  const exhausted = !hasElapsedReset && !hasUnknownWithQuota;
  return { resetsAt: earliestResetsAt, exhausted };
}

export const WorkspaceAccountOrderKeySchema = z.string().trim().min(1).max(4096);

export const ProviderAccountsPoolSchema = z
  .object({
    provider: ProviderIdSchema,
    policy: ProviderAccountPolicySchema.default({}),
    accounts: z.array(ProviderAccountSchema).default([]),
    workspaceOrders: z.record(WorkspaceAccountOrderKeySchema, z.array(AccountIdSchema)).default({}),
  })
  .superRefine((pool, ctx) => {
    const seenIds = new Set<string>();
    for (let index = 0; index < pool.accounts.length; index += 1) {
      const account = pool.accounts[index]!;
      if (account.provider !== pool.provider) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["accounts", index, "provider"],
          message: `Account '${account.id}' belongs to '${account.provider}', expected '${pool.provider}'`,
        });
      }
      if (seenIds.has(account.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["accounts", index, "id"],
          message: `Duplicate account ID '${account.id}' in '${pool.provider}' pool`,
        });
      }
      seenIds.add(account.id);
    }
    for (const [workspaceKey, order] of Object.entries(pool.workspaceOrders)) {
      const seenOrder = new Set<string>();
      for (let index = 0; index < order.length; index += 1) {
        const id = order[index]!;
        if (seenOrder.has(id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["workspaceOrders", workspaceKey, index],
            message: `Duplicate account ID '${id}' in workspace order '${workspaceKey}'`,
          });
        }
        seenOrder.add(id);
      }
    }
  });
export type ProviderAccountsPool = z.infer<typeof ProviderAccountsPoolSchema>;

/** Canonical scope key for per-workspace account orders: shared across a git repository's worktrees. */
export function accountOrderScopeId(
  workspace: Pick<WorkspaceRecord, "id" | "git" | "worktree">,
): string {
  const repoId = workspace.git?.repositoryId ?? workspace.worktree?.commonDir;
  return repoId ? `repo:${repoId}` : workspace.id;
}

export interface ResolveAccountOrderOptions {
  weeklyWindowsByAccountId?: ReadonlyMap<string, readonly WeeklyResetWindowLike[]>;
  nowMs?: number;
}

export interface ResolvedProviderAccountOrder {
  accounts: ProviderAccount[];
  isCustom: boolean;
  orderedByWeeklyReset: boolean;
  overridesWeeklyReset: boolean;
}

/**
 * Resolves the effective account priority list for a workspace. Accounts added later appear at the
 * end; removed accounts are omitted. When a workspace has no custom order and the provider enables
 * `prioritizeEarliestWeeklyReset`, accounts with known non-exhausted weekly resets run soonest
 * first, followed by accounts with unknown resets (manual order), then 0%-exhausted accounts.
 */
export function resolveProviderAccountOrder(
  pool: Pick<ProviderAccountsPool, "accounts" | "workspaceOrders"> &
    Partial<Pick<ProviderAccountsPool, "provider" | "policy">>,
  workspaceKey?: string | null,
  options?: ResolveAccountOrderOptions,
): ResolvedProviderAccountOrder {
  const wantsWeeklyReset = Boolean(
    pool.policy?.prioritizeEarliestWeeklyReset &&
      (!pool.provider || providerSupportsWeeklyReset(pool.provider)),
  );
  const hasCustom = Boolean(
    workspaceKey &&
      pool.workspaceOrders &&
      Object.prototype.hasOwnProperty.call(pool.workspaceOrders, workspaceKey),
  );
  if (hasCustom) {
    const byId = new Map(pool.accounts.map((account) => [account.id, account]));
    const ordered: ProviderAccount[] = [];
    const seen = new Set<string>();
    for (const id of pool.workspaceOrders[workspaceKey!]!) {
      const account = byId.get(id);
      if (!account || seen.has(id)) continue;
      seen.add(id);
      ordered.push(account);
    }
    for (const account of pool.accounts) {
      if (!seen.has(account.id)) ordered.push(account);
    }
    return {
      accounts: ordered,
      isCustom: true,
      orderedByWeeklyReset: false,
      overridesWeeklyReset: wantsWeeklyReset,
    };
  }
  if (!wantsWeeklyReset) {
    return {
      accounts: pool.accounts,
      isCustom: false,
      orderedByWeeklyReset: false,
      overridesWeeklyReset: false,
    };
  }
  const weeklyMap = options?.weeklyWindowsByAccountId;
  if (!weeklyMap) {
    return {
      accounts: pool.accounts,
      isCustom: false,
      orderedByWeeklyReset: true,
      overridesWeeklyReset: false,
    };
  }
  const WEEKLY_ORDER_TIER_KNOWN_ACTIVE = 0;
  const WEEKLY_ORDER_TIER_UNKNOWN = 1;
  const WEEKLY_ORDER_TIER_EXHAUSTED = 2;
  const nowMs = options?.nowMs ?? Date.now();
  const ranked = pool.accounts.map((account, manualIndex) => {
    const summary = extractAccountWeeklyReset(weeklyMap.get(account.id) ?? [], nowMs);
    const tier =
      summary.resetsAt === null
        ? WEEKLY_ORDER_TIER_UNKNOWN
        : summary.exhausted
          ? WEEKLY_ORDER_TIER_EXHAUSTED
          : WEEKLY_ORDER_TIER_KNOWN_ACTIVE;
    return { account, manualIndex, tier, resetsAt: summary.resetsAt };
  });
  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.resetsAt !== null && b.resetsAt !== null && a.resetsAt !== b.resetsAt) {
      return a.resetsAt - b.resetsAt;
    }
    return a.manualIndex - b.manualIndex;
  });
  return {
    accounts: ranked.map((entry) => entry.account),
    isCustom: false,
    orderedByWeeklyReset: true,
    overridesWeeklyReset: false,
  };
}

function makeDefaultProviderPool(provider: ProviderId): ProviderAccountsPool {
  return {
    provider,
    policy: {
      autoFallbackEnabled: true,
      waitOnAllExhaustedEnabled: true,
      prioritizeEarliestWeeklyReset: false,
    },
    accounts: [],
    workspaceOrders: {},
  };
}

export const AccountsStateSchema = z.object({
  version: z.number().int().nonnegative().default(0),
  providers: z
    .object({
      claude: ProviderAccountsPoolSchema.default(makeDefaultProviderPool("claude")),
      codex: ProviderAccountsPoolSchema.default(makeDefaultProviderPool("codex")),
      antigravity: ProviderAccountsPoolSchema.default(makeDefaultProviderPool("antigravity")),
      gemini: ProviderAccountsPoolSchema.default(makeDefaultProviderPool("gemini")),
    })
    .default({
      claude: makeDefaultProviderPool("claude"),
      codex: makeDefaultProviderPool("codex"),
      antigravity: makeDefaultProviderPool("antigravity"),
      gemini: makeDefaultProviderPool("gemini"),
    }),
  unlinkedDefaultProviders: z.array(ProviderIdSchema).default([]),
  updatedAt: z.string().datetime().optional(),
});
export type AccountsState = z.infer<typeof AccountsStateSchema>;

export const ReorderProviderAccountsRequestSchema = z
  .object({
    accountIds: z.array(AccountIdSchema),
  })
  .superRefine((req, ctx) => {
    const seen = new Set<string>();
    for (let index = 0; index < req.accountIds.length; index += 1) {
      const id = req.accountIds[index]!;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["accountIds", index],
          message: `Duplicate account ID '${id}' in reorder list`,
        });
      }
      seen.add(id);
    }
  });
export type ReorderProviderAccountsRequest = z.infer<
  typeof ReorderProviderAccountsRequestSchema
>;

export const SetWorkspaceAccountOrderRequestSchema = z
  .object({
    workspaceKey: WorkspaceAccountOrderKeySchema,
    accountIds: z.array(AccountIdSchema),
  })
  .superRefine((req, ctx) => {
    const seen = new Set<string>();
    for (let index = 0; index < req.accountIds.length; index += 1) {
      const id = req.accountIds[index]!;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["accountIds", index],
          message: `Duplicate account ID '${id}' in workspace reorder list`,
        });
      }
      seen.add(id);
    }
  });
export type SetWorkspaceAccountOrderRequest = z.infer<
  typeof SetWorkspaceAccountOrderRequestSchema
>;

export const UpdateProviderAccountPatchSchema = z.object({
  label: z.string().trim().min(1).max(100).optional(),
  enabled: z.boolean().optional(),
});
export type UpdateProviderAccountPatch = z.infer<typeof UpdateProviderAccountPatchSchema>;

export const UpdateProviderAccountPolicyPatchSchema = z.object({
  autoFallbackEnabled: z.boolean().optional(),
  waitOnAllExhaustedEnabled: z.boolean().optional(),
  prioritizeEarliestWeeklyReset: z.boolean().optional(),
});
export type UpdateProviderAccountPolicyPatch = z.infer<
  typeof UpdateProviderAccountPolicyPatchSchema
>;

export const OAuthLoginModeSchema = z.enum(["browser", "device_auth", "manual_code"]);
export type OAuthLoginMode = z.infer<typeof OAuthLoginModeSchema>;

export const SUPPORTED_OAUTH_LOGIN_MODES: Readonly<Record<ProviderId, readonly OAuthLoginMode[]>> = {
  claude: ["browser", "manual_code"],
  codex: ["browser", "device_auth"],
  antigravity: ["manual_code"],
  gemini: ["browser", "manual_code"],
};

export function isSupportedOAuthLoginMode(
  provider: ProviderId,
  mode: OAuthLoginMode,
): boolean {
  return SUPPORTED_OAUTH_LOGIN_MODES[provider].includes(mode);
}

export const StartAccountOnboardingRequestSchema = z
  .object({
    provider: ProviderIdSchema,
    label: z.string().trim().min(1).max(100).optional(),
    mode: OAuthLoginModeSchema.optional(),
    timeoutMs: z.number().int().positive().max(900_000).optional(),
  })
  .superRefine((req, ctx) => {
    if (req.mode && !isSupportedOAuthLoginMode(req.provider, req.mode)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["mode"],
        message: `OAuth login mode '${req.mode}' is not supported for provider '${req.provider}'`,
      });
    }
  });
export type StartAccountOnboardingRequest = z.infer<
  typeof StartAccountOnboardingRequestSchema
>;

export const SubmitAccountOnboardingInputRequestSchema = z.object({
  input: z.string().min(1).max(4096),
});
export type SubmitAccountOnboardingInputRequest = z.infer<
  typeof SubmitAccountOnboardingInputRequestSchema
>;

export const DiscoverDefaultAccountsRequestSchema = z.object({
  providers: z.array(ProviderIdSchema).min(1).optional(),
  forceRelink: z.boolean().optional(),
});
export type DiscoverDefaultAccountsRequest = z.infer<
  typeof DiscoverDefaultAccountsRequestSchema
>;

export const StartAccountReauthRequestSchema = z.object({
  mode: OAuthLoginModeSchema.optional(),
  timeoutMs: z.number().int().positive().max(900_000).optional(),
});
export type StartAccountReauthRequest = z.infer<typeof StartAccountReauthRequestSchema>;

export const AccountOnboardingStatusSchema = z.enum([
  "pending",
  "awaiting_user",
  "verifying",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
]);
export type AccountOnboardingStatus = z.infer<typeof AccountOnboardingStatusSchema>;

export const AccountOnboardingSessionSchema = z.object({
  sessionId: z.string().min(1),
  accountId: AccountIdSchema,
  provider: ProviderIdSchema,
  label: z.string().min(1),
  mode: OAuthLoginModeSchema,
  isReauth: z.boolean().default(false),
  status: AccountOnboardingStatusSchema,
  authUrl: z.string().url().nullable().default(null),
  deviceCode: z.string().nullable().default(null),
  awaitingCodeInput: z.boolean().default(false),
  promptMessage: z.string().nullable().default(null),
  signInCommand: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  startedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type AccountOnboardingSession = z.infer<typeof AccountOnboardingSessionSchema>;

export const AccountsUpdatedWsEventSchema = z.object({
  type: z.literal("accounts_updated"),
  accounts: AccountsStateSchema,
});
export type AccountsUpdatedWsEvent = z.infer<typeof AccountsUpdatedWsEventSchema>;

export const AccountAuthUpdatedWsEventSchema = z.object({
  type: z.literal("account_auth_updated"),
  session: AccountOnboardingSessionSchema,
});
export type AccountAuthUpdatedWsEvent = z.infer<typeof AccountAuthUpdatedWsEventSchema>;

export const RemoveProviderAccountResponseSchema = z.object({
  removed: z.boolean(),
  kind: AccountKindSchema,
  logoutAttempted: z.boolean(),
  logoutError: z.string().optional(),
});
export type RemoveProviderAccountResponse = z.infer<
  typeof RemoveProviderAccountResponseSchema
>;

export const AccountsSnapshotResponseSchema = z.object({
  accounts: AccountsStateSchema,
  onboardingSessions: z.array(AccountOnboardingSessionSchema),
});
export type AccountsSnapshotResponse = z.infer<typeof AccountsSnapshotResponseSchema>;

const UNSAFE_DISPLAY_CHARS_RE = /[\u0000-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

export const PairingOfferSchema = z.object({
  v: z.literal(1),
  relayUrl: RelayUrlSchema,
  routeId: z.string().regex(RELAY_ROUTE_ID_PATTERN, "Invalid preimage relay routeId"),
  daemonPublicKey: z.string().min(1),
  hostName: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => !UNSAFE_DISPLAY_CHARS_RE.test(value), {
      message: "Host name must not contain control or bidirectional override characters",
    }),
  inviteToken: z.string().min(8).max(256),
  expiresAt: z.string().datetime(),
});
export type PairingOffer = z.infer<typeof PairingOfferSchema>;

function utf8ToBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return globalThis.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToUtf8(input: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error("Invalid pairing offer encoding");
  }
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const mod = base64.length % 4;
  if (mod === 1) throw new Error("Invalid pairing offer length");
  const padded = mod === 0 ? base64 : base64 + "=".repeat(4 - mod);
  const binary = globalThis.atob(padded);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function encodePairingOffer(offer: PairingOffer): string {
  const validated = PairingOfferSchema.parse(offer);
  return utf8ToBase64Url(JSON.stringify(validated));
}

export function encodePairingUri(offer: PairingOffer, base = PAIRING_URI_SCHEME): string {
  return `${base}${PAIRING_OFFER_FRAGMENT}${encodePairingOffer(offer)}`;
}

export function parsePairingUri(input: string): PairingOffer {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Pairing URI is empty");
  }
  const idx = trimmed.indexOf(PAIRING_OFFER_FRAGMENT);
  const encoded = idx >= 0 ? trimmed.slice(idx + PAIRING_OFFER_FRAGMENT.length).trim() : trimmed;
  if (!encoded) {
    throw new Error("Pairing URI is missing offer payload");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlToUtf8(encoded)) as unknown;
  } catch {
    throw new Error("Malformed pairing offer payload");
  }
  return PairingOfferSchema.parse(parsed);
}

export const RelayConnectionStatusSchema = z.enum([
  "disabled",
  "connecting",
  "connected",
  "reconnecting",
  "error",
]);
export type RelayConnectionStatus = z.infer<typeof RelayConnectionStatusSchema>;

export const RelayStatusSnapshotSchema = z.object({
  status: RelayConnectionStatusSchema,
  relayUrl: z.string().nullable(),
  routeId: z.string().regex(RELAY_ROUTE_ID_PATTERN),
  daemonPublicKey: z.string().min(1),
  keyFingerprint: z.string().regex(DAEMON_KEY_FINGERPRINT_PATTERN),
  connectedClients: z.number().int().nonnegative(),
  reconnectAttempt: z.number().int().nonnegative(),
  lastConnectedAt: z.string().datetime().nullable(),
  lastError: z.string().nullable(),
});
export type RelayStatusSnapshot = z.infer<typeof RelayStatusSnapshotSchema>;

export const PairedDeviceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(128),
  pairedAt: z.string().datetime(),
  lastSeenAt: z.string().datetime(),
});
export type PairedDevice = z.infer<typeof PairedDeviceSchema>;

export const PairingOfferResponseSchema = z.object({
  offer: PairingOfferSchema,
  uri: z.string().min(1),
  keyFingerprint: z.string().regex(DAEMON_KEY_FINGERPRINT_PATTERN),
  relayStatus: RelayStatusSnapshotSchema,
});
export type PairingOfferResponse = z.infer<typeof PairingOfferResponseSchema>;

export const RemoteDaemonInfoSchema = z.object({
  hostName: z.string().min(1),
  protocolVersion: z.number().int().positive(),
  keyFingerprint: z.string().regex(DAEMON_KEY_FINGERPRINT_PATTERN),
});
export type RemoteDaemonInfo = z.infer<typeof RemoteDaemonInfoSchema>;

export const RpcMethodSchema = z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]);
export type RpcMethod = z.infer<typeof RpcMethodSchema>;

export const RemoteClientFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("pair_redeem"),
    inviteToken: z.string().min(1).max(256),
    deviceName: z.string().trim().min(1).max(128),
    pagedSessions: z.boolean().optional(),
    chatPatches: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("device_auth"),
    deviceToken: z.string().min(1).max(256),
    /** This client asks for the rest of a long session list itself, so the first part can be short. */
    pagedSessions: z.boolean().optional(),
    chatPatches: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("rpc_request"),
    id: z.string().min(1).max(128),
    method: RpcMethodSchema,
    path: z.string().startsWith("/").max(2048),
    body: z.unknown().optional(),
  }),
  ...WsClientMessageSchema.options,
  // Reports terminal text the client has received, so the daemon never floods a slow relay link.
  z.object({
    type: z.literal("terminal_ack"),
    terminalId: z.string().min(1),
    chars: z.number().int().positive(),
  }),
]);
export type RemoteClientFrame = z.infer<typeof RemoteClientFrameSchema>;

/** How many of the newest chats and imported sessions a paired device already has. */
export const RemoteSessionCursorSchema = z.object({
  chats: z.number().int().nonnegative(),
  imported: z.number().int().nonnegative(),
});
export type RemoteSessionCursor = z.infer<typeof RemoteSessionCursorSchema>;

export interface RemoteSessionPage {
  chatSessions: ChatSessionState[];
  importedSessions: ImportedSessionRecord[];
  /** Where the next page starts, or null at the end of the list. */
  next: RemoteSessionCursor | null;
}

export const RemoteServerFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("auth_ok"),
    device: PairedDeviceSchema,
    deviceToken: z.string().min(1).optional(),
    daemonInfo: RemoteDaemonInfoSchema,
  }),
  z.object({
    type: z.literal("auth_error"),
    code: z.enum(["invalid_invite", "expired_invite", "invalid_token", "revoked", "bad_request"]),
    message: z.string().min(1),
  }),
  z.object({
    type: z.literal("rpc_response"),
    id: z.string().min(1),
    status: z.number().int().min(100).max(599),
    body: z.unknown(),
  }),
]);
export type RemoteServerFrame = z.infer<typeof RemoteServerFrameSchema>;

export const PROTOCOL_VERSION = 1 as const;

export {
  applyIncomingSidebarState,
  applyStoredOrdering,
  dedupeKeys,
  hasVisibleOrderChanged,
  mergeSidebarStatePatch,
  mergeWithRemainder,
  projectSidebarView,
  RECENTS_ORDER_KEY,
  sortWorkspaceSummaries,
  type ProjectedProjectGroup,
  type ProjectedSidebarView,
} from "./sidebar.js";

export * from "./cron.js";
import {
  HostSafetyConfigPatchSchema,
  HostSafetyConfigSchema,
  LoopPauseStateSchema,
} from "./safety.js";
export * from "./safety.js";
export * from "./schedules.js";
export * from "./plugins.js";

/** Suggestions contain display metadata only, never file contents or command bodies. */
export interface PromptSuggestion {
  kind: "skill" | "command" | "file";
  name: string;
  description?: string;
}

export interface FolderListing {
  path: string;
  parent: string | null;
  folders: string[];
  more: boolean;
}

/** Subscription quota, in percent remaining and epoch milliseconds. */
export const UsagePointSchema = z.object({
  at: z.number().int(),
  remaining: z.number().min(0).max(100),
  resetsAt: z.number().int().nullable(),
});
export type UsagePoint = z.infer<typeof UsagePointSchema>;
export const UsageWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  periodMinutes: z.number().positive().nullable(),
  remaining: UsagePointSchema.shape.remaining,
  resetsAt: UsagePointSchema.shape.resetsAt,
  observedAt: z.number().int(),
  runsOutAt: z.number().int().nullable(),
  history: z.array(UsagePointSchema),
});
export type UsageWindow = z.infer<typeof UsageWindowSchema>;
export const UsageStoreSchema = z.record(z.string(), z.array(UsageWindowSchema));
export const UsageAccountSchema = z.object({
  provider: ProviderIdSchema,
  accountId: z.string(),
  label: z.string(),
  status: z.enum(["ready", "stale", "unavailable", "disconnected", "reauth_required"]),
  error: z.string().nullable().optional(),
  windows: z.array(UsageWindowSchema),
});
export type UsageAccount = z.infer<typeof UsageAccountSchema>;
export const UsageSnapshotSchema = z.object({
  accounts: z.array(UsageAccountSchema),
  observedAt: z.number().int(),
});
export type UsageSnapshot = z.infer<typeof UsageSnapshotSchema>;
export * from "./search.js";
export * from "./secrets.js";
export * from "./agent-catalog.js";
export * from "./cli-updates.js";
export { ChatFrameWriter, ChatFrameReader } from "./chat-frames.js";

/** Ephemeral host activity. Tool payloads and process identifiers stay on the host. */
export interface ActivityRow {
  target: string;
  action: string;
  mode: "read" | "control" | "wait";
  recent: boolean;
  seconds?: number;
}
export interface ActivityGroup {
  sessionId: string | null;
  rows: ActivityRow[];
}
