/** What can be read about a repository without changing it. */
import { runGit } from "../git/run-git.js";
import { NotARepositoryError, WorktreeError } from "./errors.js";

export interface Worktree {
  path: string;
  branch: string | null;
  /** The checkout the repository was cloned into; never removable. */
  main: boolean;
  locked: boolean;
  /** Git still lists it but its folder is gone. */
  missing: boolean;
}

export interface Branches {
  /** Where a new branch starts when nothing else is chosen. */
  defaultBase: string | null;
  local: string[];
  remote: string[];
}

export async function mustGit(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
  const result = await runGit(cwd, args, undefined, undefined, { timeoutMs });
  if (result.exitCode !== 0 || result.maxBufferExceeded) {
    throw new WorktreeError(result.stderr.trim() || `git ${args[0]} failed`);
  }
  return result.stdout;
}

/** The folder shared by a repository and all of its worktrees. */
export async function commonDirOf(cwd: string): Promise<string> {
  const result = await runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (result.exitCode !== 0) throw new NotARepositoryError(cwd);
  return result.stdout.replace(/\n$/, "");
}

export async function listWorktrees(cwd: string): Promise<Worktree[]> {
  await commonDirOf(cwd);
  const output = await mustGit(cwd, ["worktree", "list", "--porcelain", "-z"]);
  const found: Worktree[] = [];
  // A bare first entry still occupies the main slot, even though we omit it.
  let first = true;
  let bare = false;
  let current: Worktree | null = null;
  // Fields end with NUL and records with an extra one.
  for (const field of output.split("\0")) {
    if (!field) {
      if (current && !bare) found.push(current);
      current = null;
      bare = false;
    } else if (field.startsWith("worktree ")) {
      const path = field.slice("worktree ".length);
      current = { path, branch: null, main: first, locked: false, missing: false };
      first = false;
    } else if (field === "bare") {
      bare = true;
    } else if (current && field.startsWith("branch refs/heads/")) {
      current.branch = field.slice("branch refs/heads/".length);
    } else if (current && /^locked( |$)/.test(field)) {
      current.locked = true;
    } else if (current && /^prunable( |$)/.test(field)) {
      current.missing = true;
    }
  }
  return found.sort((a, b) => Number(b.main) - Number(a.main) || a.path.localeCompare(b.path));
}

export async function mainCheckout(cwd: string): Promise<string | undefined> {
  return (await listWorktrees(cwd)).find((tree) => tree.main && !tree.missing)?.path;
}

export async function refExists(cwd: string, ref: string): Promise<boolean> {
  const result = await runGit(cwd, ["show-ref", "--verify", "--quiet", ref]);
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  throw new WorktreeError(result.stderr.trim() || "git show-ref failed");
}

export async function defaultBase(cwd: string): Promise<string | null> {
  const head = await runGit(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  // 1 says there is no origin/HEAD; anything else is not an answer.
  if (head.exitCode !== 0 && head.exitCode !== 1) {
    throw new WorktreeError(head.stderr.trim() || "git symbolic-ref failed");
  }
  const named = head.stdout.trim();
  if (head.exitCode === 0 && (await refExists(cwd, named))) {
    return named.replace(/^refs\/remotes\//, "");
  }
  for (const ref of ["refs/remotes/origin/main", "refs/heads/main", "refs/remotes/origin/master", "refs/heads/master"]) {
    if (await refExists(cwd, ref)) return ref.replace(/^refs\/(remotes|heads)\//, "");
  }
  return (await listWorktrees(cwd))[0]?.branch ?? null;
}

export async function listBranches(cwd: string): Promise<Branches> {
  await commonDirOf(cwd);
  const output = await mustGit(cwd, [
    "for-each-ref",
    "--format=%(refname)%00%(symref)",
    "refs/heads",
    "refs/remotes",
  ]);
  const local: string[] = [];
  const remote: string[] = [];
  for (const line of output.split("\n")) {
    const [ref, symref] = line.split("\0");
    if (!ref || symref) continue;
    if (ref.startsWith("refs/heads/")) local.push(ref.slice("refs/heads/".length));
    else remote.push(ref.slice("refs/remotes/".length));
  }
  return { defaultBase: await defaultBase(cwd), local: local.sort(), remote: remote.sort() };
}
