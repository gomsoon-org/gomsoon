import { z } from "zod";

export const ProviderIdSchema = z.enum(["claude", "codex", "gemini"]);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const ModelDescriptorSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  provider: ProviderIdSchema,
  supportsReasoningEffort: z.boolean().default(false),
  reasoningLevels: z.array(z.string()).default([]),
});
export type ModelDescriptor = z.infer<typeof ModelDescriptorSchema>;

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
});
export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;

export const PROTOCOL_VERSION = 1 as const;
