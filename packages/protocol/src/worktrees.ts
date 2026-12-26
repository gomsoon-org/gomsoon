import { z } from "zod";

/** Kept on a workspace whose folder is a worktree Gomsoon made. */
export const WorkspaceWorktreeSchema = z.object({
  /** The folder shared by the repository and all of its worktrees. */
  commonDir: z.string().min(1),
  /** What a new branch started from; null for an existing one. */
  base: z.string().nullable(),
  baseCommit: z.string().nullable(),
  /** A cleanup attempt requires a fresh decision if deletion did not finish. */
  teardownAttempt: z.object({
    id: z.string().min(1),
    hash: z.string().min(1),
    message: z.string().min(1),
  }).optional(),
  /** The repository's setup commands, waiting for the user to allow them. */
  pendingSetup: z.object({
    hash: z.string().min(1),
    commands: z.array(z.string()),
    startError: z.string().optional(),
  }).optional(),
});
export type WorkspaceWorktree = z.infer<typeof WorkspaceWorktreeSchema>;

/** Read from git's files each time workspaces are listed. */
export const WorkspaceGitSchema = z.object({
  repositoryId: z.string().min(1),
  repository: z.string().min(1),
  /** Null when detached. */
  branch: z.string().nullable(),
  /** The workspace folder is the top of a checkout, not a folder inside one. */
  root: z.boolean(),
  /** A linked worktree rather than the main checkout. */
  linked: z.boolean(),
});
export type WorkspaceGit = z.infer<typeof WorkspaceGitSchema>;

export const PlaceholderBranchSchema = z.string().max(200).regex(/^[a-z]+-[a-z]+$/);

export const CreateWorktreeRequestSchema = z.object({
  branch: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("new"),
      /** Two random words when left out. */
      name: z.string().trim().min(1).max(200).optional(),
      /** Only for an untouched suggestion. An explicit name always wins. */
      suggestedName: PlaceholderBranchSchema.optional(),
      base: z.string().trim().min(1).max(200).optional(),
    }),
    z.object({ kind: z.literal("existing"), name: z.string().trim().min(1).max(200) }),
  ]),
});
export type CreateWorktreeRequest = z.infer<typeof CreateWorktreeRequestSchema>;

export const WorktreeOptionsSchema = z.object({
  repository: z.string(),
  defaultBase: z.string().nullable(),
  local: z.array(z.string()),
  remote: z.array(z.string()),
  /** A free two-word name for a new branch nobody named. */
  suggestedName: z.string(),
  /** Worktrees on disk that are not workspaces yet. */
  worktrees: z.array(z.object({ path: z.string(), branch: z.string().nullable() })),
});
export type WorktreeOptions = z.infer<typeof WorktreeOptionsSchema>;

/** What archiving a workspace would delete or stop. */
export const WorkspaceRemovalSchema = z.object({
  /** False when the folder stays on disk and the workspace only leaves the lists. */
  removesFolder: z.boolean(),
  /** Why a folder Gomsoon made is staying. */
  keptReason: z.string().optional(),
  teardown: z.object({
    commands: z.array(z.string()),
    error: z.string().optional(),
  }).optional(),
  needsConfirmation: z.boolean(),
  /** Sent back to confirm exactly what was shown. */
  confirmation: z.string(),
  branch: z.string().nullable(),
  /** Tracked files with changes that are not committed. */
  changed: z.array(z.string()),
  untracked: z.array(z.string()),
  /** Commits that are on no remote. */
  commits: z.object({ count: z.number().int().nonnegative(), subjects: z.array(z.string()) }),
  operation: z.string().nullable(),
  submodules: z.array(z.string()),
  repositories: z.array(z.string()),
  runningChats: z.number().int().nonnegative(),
  runningTerminals: z.number().int().nonnegative(),
  chats: z.number().int().nonnegative(),
});
export type WorkspaceRemoval = z.infer<typeof WorkspaceRemovalSchema>;

const TeardownDecisionSchema = z.enum(["run", "skip"]);
export type TeardownDecision = z.infer<typeof TeardownDecisionSchema>;

export const ArchiveWorkspaceRequestSchema = z.object({
  teardown: TeardownDecisionSchema.optional(),
  confirm: z.string().min(1).optional(),
});
export type ArchiveWorkspaceRequest = z.infer<typeof ArchiveWorkspaceRequestSchema>;

export const WorkspaceSetupDecisionSchema = z.object({
  hash: z.string().min(1),
  run: z.boolean(),
});
export type WorkspaceSetupDecision = z.infer<typeof WorkspaceSetupDecisionSchema>;

export const WorktreeSetupSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("none") }),
  z.object({ status: z.literal("running"), terminalId: z.string() }),
  z.object({ status: z.literal("needs_approval"), hash: z.string(), commands: z.array(z.string()) }),
]);
export type WorktreeSetup = z.infer<typeof WorktreeSetupSchema>;

const command = z.string().trim().min(1).max(4_000);
const commands = z.union([command, z.array(command).max(20)]);
/** `gomsoon.json` at the top of a repository. */
export const RepositoryConfigSchema = z.object({
  worktree: z
    .object({
      setup: commands.optional(),
      teardown: commands.optional(),
    })
    .optional(),
});

/** The daemon's answer for a workspace that is not there, which clients match on. */
export const WORKSPACE_NOT_FOUND = "Workspace not found";
/** The refusal of an archive that changed nothing, as against one that failed. */
export const ARCHIVE_NEEDS_CONFIRMATION = "Archiving this workspace needs a confirmation";
