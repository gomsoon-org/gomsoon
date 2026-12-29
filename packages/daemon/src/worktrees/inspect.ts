/**
 * What removing a worktree would take with it. Anything that cannot be established is an
 * error, never an empty answer.
 */
import { createHash, type Hash } from "node:crypto";
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { join } from "node:path";
import { drainFolders } from "./archive-scan.js";
import { resolveFilterNeutralizationEnv, runGit } from "../git/run-git.js";
import { WorktreeUnreadableError } from "./errors.js";

export interface Inspection {
  /** Null when detached. */
  branch: string | null;
  head: string | null;
  /** Tracked files that differ from the last commit, staged or not. */
  changed: string[];
  untracked: string[];
  /** Ignored as a whole, such as `node_modules/`. Ignored content is not the worktree's work. */
  ignoredFolders: string[];
  /** Commits that are on no remote and whose content has not reached the remote's branch. */
  unpushed: { count: number; subjects: string[] };
  /** A merge, rebase or similar that has not finished. */
  operation: string | null;
  submodules: string[];
  /** Other repositories or worktrees inside the folder. */
  nested: string[];
  locked: boolean;
  /** Differs whenever anything above, or the content behind it, changes. */
  fingerprint: string;
}

export interface InspectOptions {
  /** The commit a branch was made from; its history is not this worktree's work. */
  baseCommit?: string | null;
  /** What it was made from, checked for squash merges when it is a remote branch. */
  baseRef?: string | null;
}

const SHOWN_SUBJECTS = 20;
const SQUASH_CANDIDATE_LIMIT = 200;
const STATUS_TIMEOUT_MS = 60_000;
const OPERATIONS: ReadonlyArray<readonly [string, string]> = [
  ["MERGE_HEAD", "merge"],
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["sequencer", "cherry-pick"],
  ["BISECT_LOG", "bisect"],
];

export async function inspectWorktree(
  path: string,
  options: InspectOptions = {},
): Promise<Inspection> {
  try {
    return await inspect(path, options);
  } catch (error) {
    if (error instanceof WorktreeUnreadableError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new WorktreeUnreadableError(path, reason);
  }
}

async function inspect(path: string, options: InspectOptions): Promise<Inspection> {
  const env = await resolveFilterNeutralizationEnv(path);
  const run: Run = async (args, okCodes = [0], runOptions = {}) => {
    // Settings that would let git believe a file is unchanged without reading it.
    const trust = [
      "core.ignoreStat=false",
      "core.untrackedCache=false",
      "core.trustctime=true",
      "core.checkStat=default",
    ].flatMap((setting) => ["-c", setting]);
    const result = await runGit(path, [...trust, ...args], undefined, env, {
      timeoutMs: STATUS_TIMEOUT_MS,
      input: runOptions.input,
    });
    if (runOptions.allowOverflow && result.maxBufferExceeded) return result;
    // Git reports success while warning that it skipped something it could not open or read.
    if (
      !okCodes.includes(result.exitCode) ||
      result.maxBufferExceeded ||
      /could not |unable to /i.test(result.stderr)
    ) {
      throw new WorktreeUnreadableError(path, result.stderr.trim() || `git ${args[0]} failed`);
    }
    return result;
  };
  const line = async (args: string[]) => (await run(args)).stdout.replace(/\n$/, "");

  const top = await line(["rev-parse", "--show-toplevel"]);
  if ((await realpath(top)) !== (await realpath(path))) {
    throw new WorktreeUnreadableError(path, "it is no longer a worktree of its own");
  }
  const gitDir = await line(["rev-parse", "--absolute-git-dir"]);
  const headResult = await run(["rev-parse", "--verify", "--quiet", "HEAD"], [0, 1]);
  const head = headResult.exitCode === 0 ? headResult.stdout.trim() : null;
  const branch = (await run(["symbolic-ref", "--quiet", "--short", "HEAD"], [0, 1])).stdout.trim() || null;

  const changed = new Set<string>();
  const untracked: string[] = [];
  const ignoredFolders: string[] = [];
  const status = await run([
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    // Never ask a nested repository to run status with its own filters.
    // Populated gitlinks are listed and fingerprinted separately below.
    "--ignore-submodules=dirty",
    "--ignored=matching",
  ]);
  const entries = status.stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    if (code === "??") untracked.push(file);
    else if (code === "!!") {
      if (file.endsWith("/")) ignoredFolders.push(file);
    }
    else {
      changed.add(file);
      // A rename or copy is followed by where it came from.
      if (/[RC]/.test(code)) i++;
    }
  }

  const index = (await run(["ls-files", "-s", "-z"])).stdout;
  const staged = new Map<string, { mode: string; blob: string }>();
  for (const record of index.split("\0")) {
    const match = /^(\d+) ([0-9a-f]+) \d\t([\s\S]*)$/.exec(record);
    if (match) staged.set(match[3]!, { mode: match[1]!, blob: match[2]! });
  }
  for (const file of await overlooked(path, run, staged)) changed.add(file);

  const operation = await firstPresent(gitDir);
  const submodules = new Set<string>();
  for (const [file, { mode }] of staged) {
    // What a link leads to is not part of the worktree, and removing it leaves that alone.
    if (mode !== "160000") continue;
    const parent = file.split("/").slice(0, -1).join("/");
    if (parent && !(await isFolder(path, parent))) continue;
    const info = await lstat(join(path, file)).catch(ignoreMissingFile);
    if (!info) continue;
    if (!info.isDirectory()) {
      changed.add(file);
      continue;
    }
    if (await exists(join(path, file, ".git"))) submodules.add(file);
    // Git says nothing about what was put where a submodule was never checked out.
    else for (const found of await filesBelow(path, file)) untracked.push(found);
  }
  // A removed submodule keeps its own commits and stashes here until the worktree goes.
  for (const name of await keptModules(join(gitDir, "modules"))) submodules.add(name);
  const nested = await nestedRepositories(path, submodules);
  const unpushed = await unpushedCommits(run, head, options);
  const locked = await exists(join(gitDir, "locked"));

  const found = {
    branch,
    head,
    changed: [...changed].sort(),
    untracked: untracked.sort(),
    ignoredFolders: ignoredFolders.sort(),
    unpushed,
    operation,
    submodules: [...submodules].sort(),
    nested,
    locked,
  };
  // What is ignored may change under a running server; it must not undo a confirmation.
  const { ignoredFolders: _ignored, ...work } = found;
  const hash = createHash("sha256").update(JSON.stringify(work)).update(index);
  for (const file of [...found.changed, ...found.untracked]) {
    const info = await lstat(join(path, file), { bigint: true }).catch(ignoreMissingFile);
    hash.update(info ? stamp(info) : "gone;");
  }
  // Git says only that something inside these changed, not what, so their files are read too.
  const inside: string[] = [];
  for (const folder of [...found.submodules, ...repositoriesAtRisk(found)]) {
    if (await isFolder(path, folder)) inside.push(join(path, folder));
  }
  if (found.submodules.length > 0) inside.push(join(gitDir, "modules"));
  for (const folder of inside) await addTree(hash, folder);
  return { ...found, fingerprint: hash.digest("hex") };
}

/** Whether removing the worktree would delete or lose something that is not just ignored. */
export function holdsWork(found: Inspection): boolean {
  return (
    found.changed.length > 0 ||
    found.untracked.length > 0 ||
    found.submodules.length > 0 ||
    found.unpushed.count > 0 ||
    found.operation !== null ||
    repositoriesAtRisk(found).length > 0
  );
}

/** Repositories inside the folder that are not under something ignored. */
export function repositoriesAtRisk(
  found: Pick<Inspection, "nested" | "ignoredFolders">,
): string[] {
  return found.nested.filter(
    (path) => !found.ignoredFolders.some((folder) => `${path}/`.startsWith(folder)),
  );
}

function stamp(info: { size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint }): string {
  return `${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.ino};`;
}

/** Adds the name, size and times of every file below a folder, without following links. */
async function addTree(hash: Hash, root: string): Promise<void> {
  const pending = [root];
  while (pending.length > 0) {
    const folder = pending.pop()!;
    const entries = await readdir(folder, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => ignoreMissingFile(error) ?? [],
    );
    // Git rewrites its index just by looking, and what it records is in the files anyway.
    const gitDir = entries.some((entry) => entry.name === "HEAD");
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if ((gitDir && entry.name === "index") || entry.name === "node_modules") continue;
      const file = join(folder, entry.name);
      hash.update(`${file}\0`);
      if (entry.isDirectory()) pending.push(file);
      else {
        const info = await lstat(file, { bigint: true }).catch(ignoreMissingFile);
        hash.update(info ? stamp(info) : "gone;");
      }
    }
  }
}

type Run = (
  args: string[],
  okCodes?: number[],
  options?: { input?: string; allowOverflow?: boolean },
) => Promise<{ exitCode: number; stdout: string; maxBufferExceeded: boolean }>;

/** Edits to files marked assume-unchanged or skip-worktree, which `status` leaves out. */
async function overlooked(
  path: string,
  run: Run,
  staged: Map<string, { mode: string; blob: string }>,
): Promise<string[]> {
  const marked = (await run(["ls-files", "-v", "-z"])).stdout
    .split("\0")
    // Lower case is assume-unchanged; S is skip-worktree.
    .filter((record) => /^([a-z]|S) /.test(record))
    .map((record) => ({ sparse: record.toUpperCase().startsWith("S"), file: record.slice(2) }));
  const edited: string[] = [];
  const toHash: string[] = [];
  for (const { sparse, file } of marked) {
    const entry = staged.get(file);
    if (!entry || entry.mode === "160000") continue;
    const info = await lstat(join(path, file)).catch(ignoreMissingFile);
    if (!info) {
      // A sparse checkout leaves skipped files out on purpose.
      if (!sparse) edited.push(file);
    } else if (entry.mode === "120000" || info.isSymbolicLink()) {
      const link = info.isSymbolicLink() ? await readlink(join(path, file)) : null;
      const content = (await run(["cat-file", "blob", entry.blob])).stdout;
      if (link !== content) edited.push(file);
    } else {
      toHash.push(file);
    }
  }
  for (let i = 0; i < toHash.length; i += 100) {
    const files = toHash.slice(i, i + 100);
    const hashes = (await run(["hash-object", "--", ...files])).stdout.split("\n");
    files.forEach((file, at) => {
      if (hashes[at] !== staged.get(file)!.blob) edited.push(file);
    });
  }
  return edited;
}

async function unpushedCommits(
  run: Run,
  head: string | null,
  { baseCommit, baseRef }: InspectOptions,
): Promise<Inspection["unpushed"]> {
  const none = { count: 0, subjects: [] };
  if (!head) return none;
  const verify = async (revision: string) =>
    (await run(["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`], [0, 1]))
      .stdout.trim();
  const known = baseCommit && (await verify(baseCommit)) ? [baseCommit] : [];
  const range = [head, "--not", "--remotes", ...known, "--"];
  const count = Number((await run(["rev-list", "--count", ...range])).stdout.trim());
  if (count === 0) return none;

  // A squash merge leaves the commits behind although their content is on the remote.
  const targets = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"];
  if (baseRef) targets.push(`refs/remotes/${baseRef}`);
  for (const target of targets) {
    if ((await verify(target)) && (await contentReached(run, head, target))) return none;
  }
  const log = await run(["log", "--no-show-signature", `--max-count=${SHOWN_SUBJECTS}`, "--format=%s%x00", ...range]);
  const subjects = log.stdout.split("\0").map((s) => s.replace(/^\n/, "")).filter(Boolean);
  return { count, subjects };
}

/** True when `head`'s changes have already reached `target`, including via squash merge. */
async function contentReached(run: Run, head: string, target: string): Promise<boolean> {
  const baseResult = await run(["merge-base", target, head], [0, 1]);
  if (baseResult.exitCode !== 0) return false;
  const base = baseResult.stdout.trim();
  const plain = ["--quiet", "--no-ext-diff", "--no-textconv"];
  const own = await run(["diff", ...plain, base, head, "--"], [0, 1]);
  if (own.exitCode === 0) return false;
  // Exit 1 is a conflict; 128 and up a git too old to say. Neither shows the work arrived.
  const merged = await run(["merge-tree", "--write-tree", target, head], [0, 1, 128, 129]);
  if (merged.exitCode === 0) {
    const tree = await run(["rev-parse", `${target}^{tree}`]);
    if (merged.stdout.split("\n")[0] === tree.stdout.trim()) return true;
  }
  // Later commits on `target` can conflict with `merge-tree` even though the squash commit landed.
  return patchReached(run, base, head, target);
}

/** True when a single non-merge commit on `target`'s first-parent line matches `base..head`'s patch. */
async function patchReached(
  run: Run,
  base: string,
  head: string,
  target: string,
): Promise<boolean> {
  const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-renames"];
  const touched = await run(["diff", "--name-only", ...diffFlags, "-z", base, head, "--"]);
  const firstFile = touched.stdout.split("\0").find(Boolean);
  if (!firstFile) return false;

  const log = await run([
    "log",
    "--first-parent",
    "--no-merges",
    `--max-count=${SQUASH_CANDIDATE_LIMIT}`,
    "--format=%H",
    `${base}..${target}`,
    "--",
    firstFile,
  ]);
  const candidates = log.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  if (candidates.length === 0) return false;

  const branchDiff = await run(
    ["diff-tree", "-p", ...diffFlags, "--binary", base, head, "--"],
    [0],
    { allowOverflow: true },
  );
  if (branchDiff.maxBufferExceeded || !branchDiff.stdout) return false;

  // `--verbatim` preserves whitespace so indentation-only edits are never treated as merged.
  const branchPatch = await run(["patch-id", "--verbatim"], [0, 129], { input: branchDiff.stdout });
  if (branchPatch.exitCode !== 0) return false;
  const branchId = branchPatch.stdout.trim().split(/\s+/)[0];
  if (!branchId || /^0+$/.test(branchId)) return false;

  const candidateDiffs = await run(
    ["diff-tree", "-p", ...diffFlags, "--binary", "--stdin"],
    [0],
    { input: `${candidates.join("\n")}\n`, allowOverflow: true },
  );
  if (candidateDiffs.maxBufferExceeded || !candidateDiffs.stdout) return false;

  const candidatePatches = await run(["patch-id", "--verbatim"], [0, 129], {
    input: candidateDiffs.stdout,
  });
  if (candidatePatches.exitCode !== 0) return false;
  return candidatePatches.stdout
    .split("\n")
    .some((line) => line.startsWith(`${branchId} `));
}

/** Whether every step from the top down to `file` is a folder, none of them a link. */
async function isFolder(root: string, file: string): Promise<boolean> {
  let folder = root;
  for (const part of file.split("/")) {
    folder = join(folder, part);
    const info = await lstat(folder).catch(ignoreMissingFile);
    if (!info?.isDirectory()) return false;
  }
  return true;
}

/**
 * The repositories git keeps for submodules, by the path they are stored under, which may be
 * several folders deep. A folder holding none is listed too: it cannot be vouched for.
 */
async function keptModules(modules: string): Promise<string[]> {
  const kept: string[] = [];
  for (const top of await readdir(modules).catch(ignoreMissing)) {
    const repositories: string[] = [];
    const pending = [top];
    while (pending.length > 0) {
      const name = pending.pop()!;
      const entries = await readdir(join(modules, name), { withFileTypes: true }).catch(
        (error: NodeJS.ErrnoException) => ignoreMissingFile(error) ?? [],
      );
      if (entries.some((entry) => entry.name === "HEAD")) repositories.push(name);
      else for (const entry of entries) if (entry.isDirectory()) pending.push(`${name}/${entry.name}`);
    }
    kept.push(...(repositories.length > 0 ? repositories : [top]));
  }
  return kept;
}

/** Files and links in a folder of the worktree; a repository in it is reported on its own. */
async function filesBelow(root: string, start: string): Promise<string[]> {
  const found: string[] = [];
  const pending = [start];
  while (pending.length > 0) {
    const folder = pending.pop()!;
    const entries = await readdir(join(root, folder), { withFileTypes: true });
    if (folder !== start && entries.some((entry) => entry.name === ".git")) continue;
    for (const entry of entries) {
      (entry.isDirectory() ? pending : found).push(`${folder}/${entry.name}`);
    }
  }
  return found;
}

async function firstPresent(gitDir: string): Promise<string | null> {
  for (const [file, name] of OPERATIONS) {
    if (await exists(join(gitDir, file))) return name;
  }
  return null;
}

/** Walks the whole folder, without following links, for a `.git` below the top. */
export async function nestedRepositories(root: string, submodules = new Set<string>()): Promise<string[]> {
  const found: string[] = [];
  const pending = [""];
  const read = (folder: string) => readdir(join(root, folder), { withFileTypes: true });
  for await (const { folder, entries } of drainFolders(pending, read)) {
    if (folder && entries.some((entry) => entry.name === ".git")) {
      if (!submodules.has(folder)) found.push(folder);
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== ".git") pending.push(folder ? `${folder}/${entry.name}` : entry.name);
    }
  }
  return found.sort();
}

async function exists(path: string): Promise<boolean> {
  return Boolean(await lstat(path).catch(ignoreMissingFile));
}

function ignoreMissingFile(error: NodeJS.ErrnoException): null {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
  throw error;
}

function ignoreMissing(error: NodeJS.ErrnoException): string[] {
  ignoreMissingFile(error);
  return [];
}
