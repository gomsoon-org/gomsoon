/**
 * Declarative host permission rules, opt-in auto-review settings, and runaway loop guard schemas.
 */
import { z } from "zod";
import { ChatSessionProviderSchema } from "./provider-id.js";

export const PermissionRuleEffectSchema = z.enum(["allow", "ask", "deny"]);
export type PermissionRuleEffect = z.infer<typeof PermissionRuleEffectSchema>;

export const PermissionToolCategorySchema = z.enum([
  "any",
  "command",
  "read",
  "edit",
  "search",
  "subagent",
  "plan",
  "other",
]);
export type PermissionToolCategory = z.infer<typeof PermissionToolCategorySchema>;

export const HostPermissionRuleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().max(120).optional(),
  enabled: z.boolean().default(true),
  effect: PermissionRuleEffectSchema,
  category: PermissionToolCategorySchema.default("any"),
  /** Optional glob pattern matched against command text and parsed shell sub-commands. */
  commandPattern: z.string().trim().max(400).optional(),
  /** Optional path glob scope (supports ~, *, **, ?) matched against normalized target paths. */
  pathScope: z.string().trim().max(400).optional(),
});
export type HostPermissionRule = z.infer<typeof HostPermissionRuleSchema>;

export const AutoReviewConfigSchema = z.object({
  /** Null defaults to the current chat's provider when auto-review is triggered. */
  provider: ChatSessionProviderSchema.nullable().default(null),
  /** Optional model override for the reviewer invocation. */
  model: z.string().trim().min(1).max(160).nullable().default(null),
  /** Hard timeout in milliseconds; timeouts fall back to manual user approval. */
  timeoutMs: z.number().int().min(2_000).max(60_000).default(15_000),
  /** Workspace paths (cwd) where opt-in auto-review is enabled. */
  enabledWorkspaces: z.array(z.string().trim().min(1)).default([]),
});
export type AutoReviewConfig = z.infer<typeof AutoReviewConfigSchema>;

export const LoopGuardConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Number of consecutive identical failing tool calls before pausing the turn. */
  maxConsecutiveFailures: z.number().int().min(2).max(20).default(3),
});
export type LoopGuardConfig = z.infer<typeof LoopGuardConfigSchema>;

export const HostSafetyConfigSchema = z.object({
  permissionRules: z.array(HostPermissionRuleSchema).default([]),
  autoReview: AutoReviewConfigSchema.default({}),
  loopGuard: LoopGuardConfigSchema.default({}),
});
export type HostSafetyConfig = z.infer<typeof HostSafetyConfigSchema>;

export const AutoReviewConfigPatchSchema = z.object({
  provider: ChatSessionProviderSchema.nullable().optional(),
  model: z.string().trim().min(1).max(160).nullable().optional(),
  timeoutMs: z.number().int().min(2_000).max(60_000).optional(),
  enabledWorkspaces: z.array(z.string().trim().min(1)).optional(),
});
export type AutoReviewConfigPatch = z.infer<typeof AutoReviewConfigPatchSchema>;

export const LoopGuardConfigPatchSchema = z.object({
  enabled: z.boolean().optional(),
  maxConsecutiveFailures: z.number().int().min(2).max(20).optional(),
});
export type LoopGuardConfigPatch = z.infer<typeof LoopGuardConfigPatchSchema>;

export const HostSafetyConfigPatchSchema = z.object({
  permissionRules: z.array(HostPermissionRuleSchema).optional(),
  autoReview: AutoReviewConfigPatchSchema.optional(),
  loopGuard: LoopGuardConfigPatchSchema.optional(),
});
export type HostSafetyConfigPatch = z.infer<typeof HostSafetyConfigPatchSchema>;

export const LoopPauseStateSchema = z.object({
  id: z.string().min(1),
  toolName: z.string().min(1),
  toolCategory: z
    .enum(["command", "read", "edit", "search", "subagent", "plan", "other"])
    .optional(),
  command: z.string().optional(),
  summary: z.string().optional(),
  errorSnippet: z.string().optional(),
  consecutiveFailures: z.number().int().min(2),
  threshold: z.number().int().min(2),
  pausedAt: z.string().datetime(),
  /** Preserves per-turn opt-in auto-review (e.g. scheduled runs) across one-click resume. */
  autoReview: z.boolean().optional(),
});
export type LoopPauseState = z.infer<typeof LoopPauseStateSchema>;
