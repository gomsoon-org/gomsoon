import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveFilterNeutralizationEnv, runGit } from "../git/run-git.js";
import {
  BranchExistsError,
  BranchInUseError,
  InvalidBranchError,
  WorktreeError,
} from "./errors.js";
import { repositoryName } from "./describe.js";
import {
  commonDirOf,
  defaultBase,
  listWorktrees,
  mustGit,
  refExists,
  type Worktree,
} from "./repository.js";

/** A large repository can take a while to check out. */
const CHECKOUT_TIMEOUT_MS = 120_000;
/** In a worktree's git folder: says Gomsoon made it, and for which workspace. */
export const OWNER_FILE = "gomsoon-worktree.json";

export interface CreateWorktreeInput {
  cwd: string;
  /** The folder that holds every worktree Gomsoon makes. */
  root: string;
  branch: { kind: "new"; name: string; base?: string } | { kind: "existing"; name: string };
  ownerId: string;
  /** Folders already spoken for, such as by a workspace that was archived. */
  isTaken?: (path: string) => boolean;
  /** For a shared project: check the files out without any command that settings name. */
  isolated?: boolean;
}

export interface CreatedWorktree {
  path: string;
  commonDir: string;
  branch: string;
  /** What a new branch started from; null for an existing one. */
  base: string | null;
  /** The commit `base` pointed at when the branch was made. */
  baseCommit: string | null;
  ownerId: string;
  /** Where the branch was put, when this made it. */
  madeBranchAt: string | null;
  isolated?: boolean;
}

interface Plan {
  branch: string;
  base: string | null;
  /** Arguments after `worktree add`, without the folder, and what follows the folder. */
  options: string[];
  target: string;
  /** The commit a branch made here starts at, so a failed checkout can take it back. */
  made: string | null;
}

/** No attribute of the host's own applies, only what the files themselves bring. */
const NO_OWN_ATTRIBUTES = ["-c", "core.attributesFile=/dev/null"];

/**
 * The settings of the repository alone, with every command they name turned off.
 * The host's global and system settings could run a command over files that
 * someone else chose.
 */
async function isolatedEnv(cwd: string): Promise<Record<string, string>> {
  return {
    // Replaced by the count of what is turned off, when there is anything.
    GIT_CONFIG_COUNT: "0",
    ...(await resolveFilterNeutralizationEnv(cwd)),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_PARAMETERS: "",
    GIT_ATTR_NOSYSTEM: "1",
  };
}

const checkoutEnv = (cwd: string, isolated?: boolean) =>
  isolated ? isolatedEnv(cwd) : resolveFilterNeutralizationEnv(cwd);

/** Fills the empty worktree of an isolated creation. */
async function checkOutIsolated(path: string): Promise<void> {
  const top = (await mustGit(path, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
  // A setting that sends the work tree elsewhere would have files written there.
  if ((await realpath(top)) !== path) throw new WorktreeError("The new worktree is not where it was made");
  // Asked again here: settings can apply to this worktree alone.
  const env = await isolatedEnv(path);
  const filled = await runGit(
    path,
    [...NO_OWN_ATTRIBUTES, "-c", "submodule.recurse=false", "reset", "--hard", "--quiet", "--no-recurse-submodules"],
    undefined,
    env,
    { timeoutMs: CHECKOUT_TIMEOUT_MS },
  );
  if (filled.exitCode !== 0) throw new WorktreeError(filled.stderr.trim() || "git could not check out the worktree");
}

export async function createWorktree(input: CreateWorktreeInput): Promise<CreatedWorktree> {
  const { cwd, ownerId, isolated } = input;
  const commonDir = await commonDirOf(cwd);
  const worktrees = await listWorktrees(cwd);
  const plan = await planBranch(cwd, input.branch, worktrees);
  const filters = await checkoutEnv(cwd, isolated).catch((error: unknown) => {
    throw new WorktreeError(error instanceof Error ? error.message : String(error));
  });
  const path = await reserveFolder(input, commonDir, plan.branch, worktrees);

  const added = await runGit(
    cwd,
    isolated
      ? [...NO_OWN_ATTRIBUTES, "worktree", "add", "--no-checkout", ...plan.options, "--", path, plan.target]
      : ["worktree", "add", ...plan.options, "--", path, plan.target],
    undefined,
    filters,
    { timeoutMs: CHECKOUT_TIMEOUT_MS },
  );
  if (added.exitCode !== 0) {
    // Only an empty folder is removed here: git clears up after its own failures.
    await rmdir(path).catch(() => {});
    if (plan.made && !/already exists/.test(added.stderr)) {
      await runGit(cwd, ["update-ref", "-d", `refs/heads/${plan.branch}`, plan.made], undefined, filters);
    }
    throw new WorktreeError(added.stderr.trim() || "git could not create the worktree");
  }

  const { branch, base } = plan;
  const baseCommit = base ? plan.made : null;
  const created = { path, commonDir, branch, base, baseCommit, ownerId, madeBranchAt: plan.made, isolated };
  try {
    created.path = await realpath(path);
    const gitDir = (await mustGit(path, ["rev-parse", "--absolute-git-dir"])).replace(/\n$/, "");
    const note = JSON.stringify({ id: ownerId, path: created.path });
    await writeFile(join(gitDir, OWNER_FILE), note, { flag: "wx" });
    if (isolated) await checkOutIsolated(created.path);
  } catch (error) {
    await discardWorktree(cwd, created).catch(() => {});
    throw error;
  }
  return created;
}

/** What the ownership note of a worktree says, when it has one. */
export async function ownerNote(path: string): Promise<{ id?: unknown; path?: unknown } | undefined> {
  const gitDir = (await mustGit(path, ["rev-parse", "--absolute-git-dir"])).replace(/\n$/, "");
  return readFile(join(gitDir, OWNER_FILE), "utf8")
    .then((text) => JSON.parse(text) as { id?: unknown; path?: unknown })
    .catch(() => undefined);
}

/**
 * How a worktree of an isolated creation may be removed, when nothing is in it
 * beyond what its commit has; else undefined. git alone would delete ignored
 * files without a word, and counts every file that a failed checkout did not
 * write as a change.
 */
async function removable(path: string): Promise<string[] | undefined> {
  const env = await isolatedEnv(path);
  const ask = (args: string[]) =>
    runGit(path, [...NO_OWN_ATTRIBUTES, ...args], Infinity, env, { timeoutMs: CHECKOUT_TIMEOUT_MS });
  // A finished checkout has an index, and what it says of that one is left alone.
  const index = await ask(["ls-files", "--stage", "-z"]);
  if (index.exitCode !== 0) return;
  const unfilled = !index.stdout;
  if (unfilled && (await ask(["read-tree", "HEAD"])).exitCode !== 0) return;
  const status = await ask(["status", "--porcelain", "-z", "--untracked-files=all", "--ignored", "--no-renames"]);
  if (status.exitCode !== 0) return;
  const found = status.stdout.split("\0").filter(Boolean);
  if (!unfilled) return found.length ? undefined : [];
  return found.every((line) => line.startsWith(" D ")) ? ["--force"] : undefined;
}

/** Takes back a worktree nothing has used yet. Git refuses if it holds anything to lose. */
export async function discardWorktree(
  cwd: string,
  made: Pick<CreatedWorktree, "path" | "branch" | "madeBranchAt" | "isolated">,
): Promise<void> {
  const env = await checkoutEnv(cwd, made.isolated);
  const force = made.isolated ? await removable(made.path) : [];
  if (!force) {
    throw new WorktreeError(`The new worktree is left at ${made.path}: it holds files that are not its commit's`);
  }
  const removed = await runGit(
    cwd,
    ["-c", "status.showUntrackedFiles=all", "worktree", "remove", ...force, "--", made.path],
    undefined,
    env,
    { timeoutMs: CHECKOUT_TIMEOUT_MS },
  );
  if (removed.exitCode !== 0) {
    throw new WorktreeError(`The new worktree is left at ${made.path}: ${removed.stderr.trim()}`);
  }
  if (made.madeBranchAt) {
    const forget = ["update-ref", "-d", `refs/heads/${made.branch}`, made.madeBranchAt];
    await runGit(cwd, forget, undefined, env);
  }
}

async function planBranch(
  cwd: string,
  wanted: CreateWorktreeInput["branch"],
  worktrees: Worktree[],
): Promise<Plan> {
  if (wanted.kind === "new") {
    const { name } = wanted;
    await assertBranchName(cwd, name);
    if (await refExists(cwd, `refs/heads/${name}`)) throw new BranchExistsError(name);
    const base = wanted.base ?? (await defaultBase(cwd));
    if (!base) throw new InvalidBranchError("Choose a branch to start from");
    // A tag of the same name must not stand in for the branch.
    let ref = base;
    for (const full of [`refs/heads/${base}`, `refs/remotes/${base}`]) {
      if (await refExists(cwd, full)) {
        ref = full;
        break;
      }
    }
    const commit = await commitOf(cwd, ref);
    return { branch: name, base, options: ["--no-track", "-b", name], target: commit, made: commit };
  }

  const { name } = wanted;
  await assertBranchName(cwd, name);
  if (await refExists(cwd, `refs/heads/${name}`)) return checkOut(name, worktrees);
  const remotes = (await mustGit(cwd, ["remote"])).split("\n").filter(Boolean);
  const remote = remotes.find((candidate) => name.startsWith(`${candidate}/`));
  if (!remote || !(await refExists(cwd, `refs/remotes/${name}`))) {
    throw new InvalidBranchError(`There is no branch named ${name}`);
  }
  const local = name.slice(remote.length + 1);
  await assertBranchName(cwd, local);
  if (await refExists(cwd, `refs/heads/${local}`)) return checkOut(local, worktrees);
  return {
    branch: local,
    base: null,
    options: ["--track", "-b", local],
    target: `refs/remotes/${name}`,
    made: await commitOf(cwd, `refs/remotes/${name}`),
  };
}

function checkOut(branch: string, worktrees: Worktree[]): Plan {
  const holder = worktrees.find((worktree) => worktree.branch === branch);
  if (holder?.missing) {
    throw new WorktreeError(
      `${branch} belongs to a worktree whose folder is gone: ${holder.path}. Run git worktree prune, then try again.`,
    );
  }
  if (holder) throw new BranchInUseError(branch, holder.path);
  return { branch, base: null, options: [], target: branch, made: null };
}

/** Git's own rules, plus names that would read as an option or as something else. */
async function assertBranchName(cwd: string, name: string): Promise<void> {
  const invalid = new InvalidBranchError(`"${name}" is not a valid branch name`);
  if (!name || name.startsWith("-") || name === "HEAD") throw invalid;
  const checked = await runGit(cwd, ["check-ref-format", "--branch", name]);
  // `--branch` expands shorthands such as @{-1}; only a literal name is accepted.
  if (checked.exitCode !== 0 || checked.stdout.replace(/\n$/, "") !== name) throw invalid;
}

async function commitOf(cwd: string, revision: string): Promise<string> {
  const result = await runGit(cwd, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${revision}^{commit}`,
  ]);
  if (revision.startsWith("-") || result.exitCode !== 0) {
    throw new InvalidBranchError(`There is no commit to start from at "${revision}"`);
  }
  return result.stdout.trim();
}

/** An empty folder of its own, `<root>/<repository>-<id>/<branch>`, that nothing else used. */
async function reserveFolder(
  { root, isTaken }: CreateWorktreeInput,
  commonDir: string,
  branch: string,
  worktrees: Worktree[],
): Promise<string> {
  const id = createHash("sha1").update(commonDir).digest("hex").slice(0, 8);
  const parent = join(root, `${folderName(repositoryName(commonDir))}-${id}`);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const realParent = await realpath(parent);
  const registered = new Set(worktrees.map((worktree) => worktree.path));
  for (let n = 1; n <= 100; n++) {
    const name = n === 1 ? folderName(branch) : `${folderName(branch)}-${n}`;
    const path = join(parent, name);
    const real = join(realParent, name);
    if (registered.has(real) || isTaken?.(real) || (await lstat(path).catch(() => null))) continue;
    try {
      await mkdir(path);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new WorktreeError(`There are too many worktree folders for ${branch}`);
}

function folderName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 60) || "worktree";
}
