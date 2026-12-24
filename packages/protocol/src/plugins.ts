/** Plugins: programs the user adds to the daemon. */
import { z } from "zod";

export const PluginStatusSchema = z.enum([
  "starting",
  "running",
  /** The user turned this plugin off. */
  "disabled",
  /** Plugins as a whole are turned off. */
  "off",
  "failed",
]);
export type PluginStatus = z.infer<typeof PluginStatusSchema>;

export const PluginSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("folder"), path: z.string() }),
  z.object({ kind: z.literal("github"), repository: z.string() }),
]);
export type PluginSourceInfo = z.infer<typeof PluginSourceSchema>;

export const PluginCommitSchema = z.object({
  commit: z.string(),
  subject: z.string(),
  committedAt: z.string(),
});
export type PluginCommit = z.infer<typeof PluginCommitSchema>;

export const PluginSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  version: z.string().nullable(),
  source: PluginSourceSchema,
  /** The installed commit of a GitHub plugin. */
  revision: PluginCommitSchema.nullable(),
  /** The Gomsoon versions the plugin says it works with. */
  requirement: z.string().nullable(),
  enabled: z.boolean(),
  status: PluginStatusSchema,
  error: z.string().nullable(),
  /** The tools it gives agents while it runs. */
  tools: z.array(z.string()),
});
export type PluginSummary = z.infer<typeof PluginSummarySchema>;

export const PluginListSchema = z.object({
  /** The switch over all plugins. */
  enabled: z.boolean(),
  /** The running Gomsoon version, which requirements are checked against. */
  version: z.string(),
  /** Whether agents get tools at all; plugin tools depend on it. */
  agentTools: z.boolean(),
  plugins: z.array(PluginSummarySchema),
});
export type PluginList = z.infer<typeof PluginListSchema>;

export const InstallPluginRequestSchema = z.object({
  /** A GitHub `owner/repository`, or a folder on the computer the daemon runs on. */
  source: z.string().trim().min(1).max(4096),
  /** Also turns plugins on. The app does after the user confirms; the command line does not. */
  turnOn: z.boolean().default(false),
});
export type InstallPluginRequest = z.input<typeof InstallPluginRequestSchema>;

export const SetPluginsEnabledRequestSchema = z.object({ enabled: z.boolean() });

export const PluginUpdateCheckSchema = z.object({
  current: PluginCommitSchema,
  /** Null when the installed commit is the latest. */
  latest: PluginCommitSchema.nullable(),
});
export type PluginUpdateCheck = z.infer<typeof PluginUpdateCheckSchema>;

export const ApplyPluginUpdateRequestSchema = z.object({
  /** The commit the user was shown. Nothing else is installed. */
  commit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "Give the whole commit id that the update check showed"),
});

export const PluginLogEntrySchema = z.object({
  at: z.string(),
  stream: z.enum(["stdout", "stderr", "system"]),
  text: z.string(),
});
export type PluginLogEntry = z.infer<typeof PluginLogEntrySchema>;

export const PluginRequestSchema = z.object({ input: z.unknown().optional() });

export interface PluginsUpdatedWsEvent {
  type: "plugins_updated";
}

/** Something a plugin's background code tells its own screen. */
export interface PluginEventWsEvent {
  type: "plugin_event";
  pluginId: string;
  name: string;
  payload: unknown;
}
