/**
 * The only code that deletes a worktree folder. It acts on a folder Gomsoon made, after
 * looking at it again, and lets git do the deleting. The one other deletion is
 * `discardWorktree`, which takes back, unforced, a worktree that was never handed out.
 */
import { lstat, readdir, readFile, realpath, rmdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { drainFolders } from "./archive-scan.js";
import { resolveFilterNeutralizationEnv, runGit } from "../git/run-git.js";
import { OWNER_FILE } from "./create.js";
import {
  NestedWorktreeError,
  NotConfirmedError,
  NotOwnedError,
  RemoveFailedError,
  RepositoryInUseError,
  WorktreeLockedError,
  WorktreeUnreadableError,
} from "./errors.js";
import { inspectWorktree, type Inspection } from "./inspect.js";
import { keepLooseCommits } from "./keep.js";
import { commonDirOf, listWorktrees, mustGit } from "./repository.js";
import { readRepositoryFile } from "./repository-file.js";

/** Long enough for a folder full of dependencies; being cut off half way helps nobody. */
const REMOVE_TIMEOUT_MS = 600_000;

/** What the daemon recorded when it made the worktree. */
export interface OwnedWorktree {
  path: string;
  commonDir: string;
  ownerId: string;
  base: string | null;
  baseCommit: string | null;
}

export interface RemoveOptions {
  protectIgnored?: boolean;
  /** The fingerprint of an inspection the person said yes to. */
  confirmed?: string;
  /** Delete whatever is there, on the word of the caller. */
  force?: boolean;
  /** Whether what was found can be deleted without asking. */
  mayDiscard: (inspection: Inspection) => boolean;
}

/**
 * What removing the worktree would take, after checking that it may be removed at all.
 * Null when there is no folder left to remove.
 */
export async function examineWorktree(worktree: OwnedWorktree): Promise<Inspection | null> {
  const { path } = worktree;
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw new WorktreeUnreadableError(path, error.message);
  });
  if (!info) return null;
  if (!info.isDirectory() || (await realpath(path)) !== path) throw new NotOwnedError(path);
  await assertOwned(worktree);

  const inspection = await inspectWorktree(path, {
    baseCommit: worktree.baseCommit,
    baseRef: worktree.base,
  });
  if (inspection.locked) throw new WorktreeLockedError(path);
  await assertNoWorktreesInside(path, inspection);
  await assertNothingDependsOnIt(path);
  return inspection;
}

export async function removeWorktree(
  worktree: OwnedWorktree,
  options: RemoveOptions,
): Promise<{ removed: boolean; keptRefs: string[] }> {
  const { path, commonDir } = worktree;
  const inspection = await examineWorktree(worktree);
  // Nothing to delete. Git's own record stays: the folder may only have been moved.
  if (!inspection) return { removed: false, keptRefs: [] };
  const confirmed = options.force === true || options.confirmed === inspection.fingerprint;
  if (!confirmed && !options.mayDiscard(inspection)) throw new NotConfirmedError(inspection);

  const env = await resolveFilterNeutralizationEnv(path);
  const gitDir = (await mustGit(path, ["rev-parse", "--absolute-git-dir"])).replace(/\n$/, "");
  const keptRefs = await keepLooseCommits(path, gitDir, commonDir, inspection.head, env);
  // Git refuses a worktree with this folder even when nothing is in it. Only an empty one goes.
  await rmdir(join(gitDir, "modules")).catch(() => {});

  // Unforced, git checks once more for changed and untracked files and stops if it finds any.
  const forceGit =
    confirmed &&
    inspection.changed.length + inspection.untracked.length + inspection.submodules.length > 0;
  if (options.protectIgnored &&
      await mustGit(path, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])) {
    throw new NotConfirmedError(inspection);
  }
  const removed = await runGit(
    commonDir,
    [
      `--git-dir=${commonDir}`,
      // Its own check obeys this setting, and would otherwise not see untracked files.
      "-c",
      "status.showUntrackedFiles=all",
      "worktree",
      "remove",
      ...(forceGit ? ["--force"] : []),
      "--",
      path,
    ],
    undefined,
    env,
    { timeoutMs: REMOVE_TIMEOUT_MS },
  );
  if (removed.exitCode !== 0 || (await lstat(path).catch(() => null))) {
    const reason = removed.stderr.trim();
    // Git stops with 128 before it deletes anything, such as when new work has appeared.
    if (removed.exitCode === 128 && (await assertOwned(worktree).then(() => true, () => false))) {
      throw new RemoveFailedError(`Nothing was removed. ${reason}`);
    }
    // Git forgets the worktree even when it could not delete all of it, so this is by hand.
    throw new RemoveFailedError(
      `Git stopped before everything was deleted. What is left is in ${path}. Look at it before you delete it. ${reason}`.trim(),
    );
  }
  return { removed: true, keptRefs };
}

/**
 * The folder must still be the very worktree made for this workspace: of the same repository,
 * with the note left in git's folder for it. A worktree made again by hand has no note.
 */
export async function assertOwned({ path, commonDir, ownerId }: OwnedWorktree): Promise<void> {
  let gitDir: string;
  let repository: string;
  try {
    repository = await commonDirOf(path);
    gitDir = (await mustGit(path, ["rev-parse", "--absolute-git-dir"])).replace(/\n$/, "");
  } catch (error) {
    throw new WorktreeUnreadableError(path, error instanceof Error ? error.message : String(error));
  }
  const note = await readFile(join(gitDir, OWNER_FILE), "utf8")
    .then((text) => JSON.parse(text) as { id?: unknown; path?: unknown })
    .catch(() => null);
  if (
    repository !== commonDir ||
    dirname(gitDir) !== join(commonDir, "worktrees") ||
    note?.id !== ownerId ||
    note?.path !== path
  ) {
    throw new NotOwnedError(path);
  }
}

/** Another worktree inside may be anyone's, so it is never taken along. */
async function assertNoWorktreesInside(path: string, inspection: Inspection): Promise<void> {
  const inside = new Set<string>();
  for (const worktree of await listWorktrees(path)) {
    if (!worktree.missing && worktree.path.startsWith(`${path}/`)) inside.add(worktree.path);
  }
  for (const nested of inspection.nested) {
    // A `.git` file rather than a folder marks a linked worktree, of this repository or another.
    const marker = await lstat(join(path, nested, ".git")).catch(() => null);
    if (marker?.isFile()) inside.add(join(path, nested));
  }
  if (inside.size > 0) throw new NestedWorktreeError(path, [...inside].sort());
}

/** Whether `dotGit` is the file of the worktree that git's `record` folder is about. */
async function leadsBack(dotGit: string, record: string): Promise<boolean> {
  if (basename(dotGit) !== ".git") return false;
  const target = await gitDirNamedBy(dirname(dotGit));
  const real = (folder: string) => realpath(folder).catch(() => null);
  return target !== null && (await real(target)) === (await real(record));
}

/** Where a folder's `.git` file says its git folder is; null without a readable one. */
async function gitDirNamedBy(folder: string): Promise<string | null> {
  const text = await readRepositoryFile(folder, ".git").catch(() => undefined);
  const named = text?.replace(/^gitdir:/, "").trim();
  return named ? resolve(folder, named) : null;
}

/** Whether git keeps this folder's history as one worktree of a repository among others. */
async function isLinkedWorktree(folder: string): Promise<boolean> {
  const gitDir = await gitDirNamedBy(folder);
  if (gitDir === null) return true;
  // Only a linked worktree's git folder points at a shared one. One that cannot be seen counts.
  const without = await lstat(join(gitDir, "commondir")).then(
    () => null,
    (error: NodeJS.ErrnoException) => error,
  );
  return without?.code !== "ENOENT" || !(await lstat(gitDir).catch(() => null));
}

/**
 * Looks in every folder, however deep, for another repository's worktree, which may sit where
 * a submodule would, and for a repository with worktrees outside, which keep their history here.
 */
async function assertNothingDependsOnIt(path: string): Promise<void> {
  const gitDir = (await mustGit(path, ["rev-parse", "--absolute-git-dir"])).replace(/\n$/, "");
  const found = new Set<string>();
  const inside: string[] = [];
  let unconfirmed = false;
  const pending = [path, join(gitDir, "modules")];
  const read = (folder: string) =>
    readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw new WorktreeUnreadableError(path, error.message);
    });
  for await (const { folder, entries } of drainFolders(pending, read)) {
    for (const entry of entries) {
      if (entry.isDirectory()) pending.push(join(folder, entry.name));
    }
    const marked = entries.some((e) => e.name === ".git" && e.isFile());
    if (marked && folder !== path && (await isLinkedWorktree(folder))) inside.push(folder);
    // Git writes folders and plain files here. A link is someone else's and is not followed.
    const isFolder = (name: string) => entries.some((e) => e.name === name && e.isDirectory());
    if (!entries.some((e) => e.name === "HEAD") || !isFolder("worktrees")) continue;
    const records = join(folder, "worktrees");
    for (const record of await readdir(records, { withFileTypes: true }).catch(() => [])) {
      if (!record.isDirectory()) continue;
      const own = join(records, record.name);
      const pointer = await readRepositoryFile(own, "gitdir").catch(() => undefined);
      if (pointer === undefined) continue;
      const dotGit = resolve(own, pointer.trim());
      const tree = dirname(dotGit);
      if (tree === path || tree.startsWith(`${path}/`)) continue;
      // Named only when it leads back here: a repository can write this file to point anywhere.
      if (await leadsBack(dotGit, own)) {
        found.add(tree);
        continue;
      }
      // A locked worktree may be on a drive that is not attached just now.
      const locked = await lstat(join(own, "locked")).catch(() => null);
      if (locked || (await lstat(dotGit).catch(() => null))) unconfirmed = true;
    }
  }
  if (inside.length > 0) throw new NestedWorktreeError(path, inside.sort());
  if (unconfirmed || found.size > 0) throw new RepositoryInUseError(path, [...found].sort());
}
