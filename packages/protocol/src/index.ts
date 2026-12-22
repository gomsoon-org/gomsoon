import { z } from "zod";

export const ProviderIdSchema = z.enum(["claude", "codex", "gemini"]);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const PROVIDER_IDS: readonly ProviderId[] = ProviderIdSchema.options;

export const ModelDescriptorSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  provider: ProviderIdSchema,
  description: z.string().optional(),
  isDefault: z.boolean().default(false),
  supportsReasoningEffort: z.boolean().default(false),
  reasoningLevels: z.array(z.string()).default([]),
  defaultReasoningLevel: z.string().optional(),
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
  provider: ProviderIdSchema,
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

export const ProviderCatalogSnapshotSchema = z.object({
  provider: ProviderIdSchema,
  enabled: z.boolean(),
  available: z.boolean(),
  binaryPath: z.string().nullable(),
  models: z.array(ModelDescriptorSchema),
  discoveredAt: z.string().datetime(),
  error: ProviderStatusErrorSchema.optional(),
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

export const WorkspaceStatusSchema = z.enum(["active", "needs_input", "idle", "done"]);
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
  projectId: z.string().trim().min(1),
  name: z.string().trim().min(1),
  branch: z.string().min(1).optional(),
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

export const DaemonConfigSchema = z.object({
  port: z.number().int().min(0).max(65535).default(7420),
  host: z.string().default("127.0.0.1"),
  appendSystemPrompt: z.string().default(""),
  relayUrl: z.string().url().optional(),
  providerEnv: z
    .record(ProviderIdSchema, z.record(z.string(), z.string()))
    .default({}),
  providers: z.record(ProviderIdSchema, ProviderConfigSchema).default({}),
  agentProfiles: z.array(AgentProfileSchema).default([]),
  catalogRefreshTimeoutMs: z.number().int().positive().default(15_000),
});
export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;

export const ChatSessionProviderSchema = z.enum([
  "claude",
  "codex",
  "gemini",
  "antigravity",
]);
export type ChatSessionProvider = z.infer<typeof ChatSessionProviderSchema>;

export const PermissionModeSchema = z.enum(["auto", "ask", "plan"]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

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

export const CreateChatSessionRequestSchema = z.object({
  workspaceId: z.string().min(1),
  provider: ChatSessionProviderSchema,
  title: z.string().trim().min(1).max(160).optional(),
  model: z.string().trim().min(1).optional(),
  mode: PermissionModeSchema.default("auto"),
});
export type CreateChatSessionRequest = z.infer<typeof CreateChatSessionRequestSchema>;

export const SendTurnRequestSchema = z.object({
  prompt: z.string().trim().min(1),
  mode: PermissionModeSchema.optional(),
  model: z.string().trim().min(1).nullable().optional(),
  reasoningEffort: z.string().trim().min(1).optional(),
});
export type SendTurnRequest = z.infer<typeof SendTurnRequestSchema>;

export const RespondPermissionRequestSchema = z.object({
  decision: PermissionDecisionSchema,
});
export type RespondPermissionRequest = z.infer<typeof RespondPermissionRequestSchema>;

export const ChatToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  status: z.enum(["pending", "running", "done", "error"]).default("running"),
  summary: z.string().default(""),
  input: z.string().optional(),
  output: z.string().optional(),
});
export type ChatToolCall = z.infer<typeof ChatToolCallSchema>;

export const ChatMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["user", "assistant", "system"]),
  text: z.string(),
  timestamp: z.string().datetime(),
  streaming: z.boolean().default(false),
  toolCalls: z.array(ChatToolCallSchema).default([]),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const PermissionRequestSchema = z.object({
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
});
export type PermissionRequest = z.infer<typeof PermissionRequestSchema>;

export const ChatSessionStatusSchema = z.enum([
  "idle",
  "running",
  "waiting_permission",
  "error",
]);
export type ChatSessionStatus = z.infer<typeof ChatSessionStatusSchema>;

export const ChatSessionStateSchema = z.object({
  sessionId: z.string().min(1),
  workspaceId: z.string().min(1),
  provider: ChatSessionProviderSchema,
  nativeId: z.string().min(1).nullable().optional(),
  title: z.string().min(1),
  cwd: z.string().min(1),
  model: z.string().min(1).optional(),
  mode: PermissionModeSchema.default("auto"),
  status: ChatSessionStatusSchema.default("idle"),
  revision: z.number().int().nonnegative().default(0),
  activeTurnId: z.string().min(1).nullable().optional(),
  pendingPermissions: z.array(PermissionRequestSchema).default([]),
  messages: z.array(ChatMessageSchema).default([]),
  importedAt: z.string().datetime().optional(),
  transcriptTruncated: z.boolean().default(false),
  error: z.string().nullable().optional(),
  updatedAt: z.string().datetime(),
});
export type ChatSessionState = z.infer<typeof ChatSessionStateSchema>;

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
  workspaceId: z.string().min(1),
  cols: z.number().int().min(20).max(400).default(80),
  rows: z.number().int().min(5).max(160).default(24),
});
export type CreateTerminalRequest = z.infer<typeof CreateTerminalRequestSchema>;

export const TerminalSessionSummarySchema = z.object({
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
  relayUrl: z.string().url().optional(),
  providers: z.record(ProviderIdSchema, RedactedProviderConfigSchema).default({}),
  agentProfiles: z.array(AgentProfileSchema).default([]),
  catalogRefreshTimeoutMs: z.number().int().positive(),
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
  host: z.string().trim().min(1).optional(),
  appendSystemPrompt: z.string().optional(),
  relayUrl: z.string().url().nullable().optional(),
  catalogRefreshTimeoutMs: z.number().int().positive().optional(),
  providers: z.record(ProviderIdSchema, ProviderConfigPatchSchema).optional(),
});
export type DaemonConfigPatch = z.infer<typeof DaemonConfigPatchSchema>;

export const RevealEnvRequestSchema = z.object({
  provider: ProviderIdSchema,
  key: z.string().min(1),
});
export type RevealEnvRequest = z.infer<typeof RevealEnvRequestSchema>;

export const PROTOCOL_VERSION = 1 as const;

export {
  applyIncomingSidebarState,
  applyStoredOrdering,
  dedupeKeys,
  hasVisibleOrderChanged,
  mergeSidebarStatePatch,
  mergeWithRemainder,
  projectSidebarView,
  type ProjectedProjectGroup,
  type ProjectedSidebarView,
} from "./sidebar.js";
