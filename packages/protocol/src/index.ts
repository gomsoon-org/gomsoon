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

export const SidebarVisibilitySchema = z.object({
  showArchived: z.boolean().default(false),
  showEmptyProjects: z.boolean().default(true),
  compactMode: z.boolean().default(false),
});
export type SidebarVisibility = z.infer<typeof SidebarVisibilitySchema>;

export const SidebarStateSchema = z.object({
  version: z.number().int().nonnegative().default(0),
  projectOrder: z.array(z.string()).default([]),
  workspaceOrderByProject: z.record(z.string(), z.array(z.string())).default({}),
  pinnedWorkspaceIds: z.array(z.string()).default([]),
  visibility: SidebarVisibilitySchema.default({}),
  updatedAt: z.string().datetime().optional(),
});
export type SidebarState = z.infer<typeof SidebarStateSchema>;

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

export const NativeSessionSummarySchema = z.object({
  provider: ProviderIdSchema,
  nativeId: z.string().min(1),
  cwd: z.string().min(1),
  title: z.string().min(1),
  updatedAt: z.string().datetime(),
});
export type NativeSessionSummary = z.infer<typeof NativeSessionSummarySchema>;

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

export const PROTOCOL_VERSION = 1 as const;
