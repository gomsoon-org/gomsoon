/**
 * Commits that only a worktree's own reflog, refs and unfinished work point at would be left
 * for git to prune once the worktree goes. They are given a ref under `refs/gomsoon/kept`.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runGit } from "../git/run-git.js";
import { WorktreeError } from "./errors.js";

const KEPT_REFS = "refs/gomsoon/kept";
/** Files in a worktree's git folder that name commits, such as edits a rebase set aside. */
const HOLDERS = [
  "ORIG_HEAD",
  "MERGE_HEAD",
  "MERGE_AUTOSTASH",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge/autostash",
  "rebase-merge/orig-head",
  "rebase-merge/stopped-sha",
  "rebase-merge/amend",
  "rebase-apply/autostash",
  "rebase-apply/orig-head",
];
const PER_CALL = 500;

export async function keepLooseCommits(
  path: string,
  gitDir: string,
  commonDir: string,
  head: string | null,
  env: Record<string, string>,
): Promise<string[]> {
  const run = async (args: string[]) => {
    const result = await runGit(path, args, undefined, env);
    if (result.exitCode !== 0 || result.maxBufferExceeded) {
      throw new WorktreeError(result.stderr.trim() || `git ${args[0]} failed`);
    }
    return result.stdout.split("\n").filter(Boolean);
  };

  const named = new Set<string>(head ? [head] : []);
  if (head) for (const oid of await run(["rev-list", "--walk-reflogs", "HEAD", "--"])) named.add(oid);
  // Reftable has no logs/HEAD file. Include old as well as new tips, even
  // when HEAD is unborn and cannot be walked as a revision.
  if ((await run(["rev-parse", "--show-ref-format"]))[0] === "reftable") {
    // --single-worktree still includes shared branch and stash reflogs.
    // Only add tips which will lose their last reflog when this worktree goes.
    const tips = ["rev-list", "--single-worktree", "--reflog", "--no-walk", "--all", "--"];
    const shared = new Set(await run([`--git-dir=${commonDir}`, ...tips]));
    for (const oid of await run(tips)) if (!shared.has(oid)) named.add(oid);
  }
  const own = ["refs/worktree", "refs/bisect", "refs/rewritten"];
  for (const oid of await run(["for-each-ref", "--format=%(objectname)", ...own])) named.add(oid);
  const read = (file: string) =>
    readFile(join(gitDir, file), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
      throw error;
    });
  const name = (words: string[]) => {
    for (const oid of words) if (/^[0-9a-f]{40,64}$/.test(oid)) named.add(oid);
  };
  for (const file of HOLDERS) name((await read(file)).split(/\s+/));
  // Git cannot walk the reflog of a HEAD without a commit. Each line starts with two commits.
  for (const line of (await read("logs/HEAD")).split("\n")) name(line.split(" ", 2));

  // Of the commits no branch, tag or remote reaches, only the ends need a ref.
  const loose = new Set<string>();
  const parents = new Set<string>();
  const oids = [...named];
  const reached = ["--branches", "--tags", "--remotes", `--glob=${KEPT_REFS}`, "--glob=refs/stash"];
  for (let at = 0; at < oids.length; at += PER_CALL) {
    const lines = await run([
      "rev-list",
      "--parents",
      "--ignore-missing",
      ...oids.slice(at, at + PER_CALL),
      "--not",
      ...reached,
      "--",
    ]);
    for (const line of lines) {
      const [commit, ...from] = line.split(" ");
      loose.add(commit!);
      for (const parent of from) parents.add(parent);
    }
  }
  const kept: string[] = [];
  for (const oid of loose) {
    if (parents.has(oid)) continue;
    await run(["update-ref", `${KEPT_REFS}/${oid}`, oid]);
    kept.push(`${KEPT_REFS}/${oid}`);
  }
  return kept;
}
