import { z } from "zod";

/** Opt-in OS write sandbox mode for personal chats, scheduled runs, and custom agents. */
export const SandboxModeSchema = z.enum(["off", "workspace-write"]);
export type SandboxMode = z.infer<typeof SandboxModeSchema>;

export const UpdateWorkspaceSandboxRequestSchema = z.strictObject({
  sandboxMode: SandboxModeSchema,
});
export type UpdateWorkspaceSandboxRequest = z.infer<typeof UpdateWorkspaceSandboxRequestSchema>;

/**
 * Resolves the effective OS write sandbox mode from an explicit per-chat/schedule
 * override and the workspace default. `null` or `undefined` inherits the workspace.
 */
export function resolveSandboxMode(
  override: SandboxMode | null | undefined,
  workspaceDefault: SandboxMode | null | undefined,
): SandboxMode {
  if (override === "off" || override === "workspace-write") return override;
  if (workspaceDefault === "workspace-write") return "workspace-write";
  return "off";
}
