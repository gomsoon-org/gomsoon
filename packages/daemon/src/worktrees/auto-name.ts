import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { resolveFilterNeutralizationEnv, runGit } from "../git/run-git.js";
import { assertOwned, type OwnedWorktree } from "./remove.js";
import { mustGit } from "./repository.js";

/** A push by URL can leave no tracking ref. Also check separate push destinations. */
async function remoteHeads(cwd: string, signal: AbortSignal): Promise<Set<string>> {
  const urls = new Set<string>();
  for (const remote of (await mustGit(cwd, ["remote"])).split("\n").filter(Boolean)) {
    for (const flags of [[], ["--push"]]) {
      const output = await mustGit(cwd, ["remote", "get-url", ...flags, "--all", "--", remote]);
      for (const url of output.trimEnd().split("\n")) {
        if (!url || url.startsWith("-")) throw new Error("Unknown remote");
        urls.add(isAbsolute(url) || url.includes(":") ? url : resolve(cwd, url));
      }
    }
  }
  const names = new Set<string>();
  for (const url of urls) {
    signal.throwIfAborted();
    // Outside the checkout so a repository cannot supply an SSH command or credential helper.
    const result = await runGit(tmpdir(), ["ls-remote", "--heads", "--", url], undefined, {
      GIT_ALLOW_PROTOCOL: "https:ssh:file:git:http",
      GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
      GIT_ASKPASS: "/usr/bin/false",
    });
    if (result.exitCode !== 0) throw new Error("Cannot check remote branches");
    for (const line of result.stdout.split("\n").filter(Boolean)) {
      const name = /^[0-9a-f]+\trefs\/heads\/(.+)$/.exec(line)?.[1];
      if (!name) throw new Error("Unknown remote branch");
      names.add(name);
    }
  }
  return names;
}

async function unchanged(tree: OwnedWorktree, original: string): Promise<boolean> {
  const { path, baseCommit } = tree;
  if (!baseCommit || !tree.base) return false;
  await assertOwned(tree);
  const config = await runGit(path, ["config", "--get-regexp", "^branch\\." + original + "\\."]);
  if (config.exitCode !== 1) return false;
  const head = await mustGit(path, ["symbolic-ref", "--quiet", "HEAD"]);
  if (head.trim() !== "refs/heads/" + original) return false;
  // A user can replace a branch with one at the very same commit. Only the original
  // creation entry from worktree add --no-track -b <name> <commit> should be present.
  const log = await mustGit(path, ["reflog", "show", "-2", "--format=%H %gs", "refs/heads/" + original]);
  if (log.trim() !== baseCommit + " branch: Created from " + baseCommit) return false;
  const tip = await mustGit(path, ["rev-parse", "--verify", "HEAD"]);
  return tip.trim() === baseCommit;
}

/** Never force a rename. A failed check or generation leaves the chat and checkout alone. */
export async function renamePlaceholder(
  tree: OwnedWorktree,
  original: string,
  generate: () => Promise<string>,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    signal.throwIfAborted();
    if (!(await unchanged(tree, original))) return null;
    signal.throwIfAborted();
    const desired = (await generate()).trim();
    if (desired === original || desired.length > 100 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(desired)) {
      return null;
    }
    const taken = await remoteHeads(tree.path, signal);
    if (taken.has(original)) return null;
    const local = await mustGit(tree.path, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]);
    for (const ref of local.split("\n")) {
      if (ref.startsWith("refs/heads/")) taken.add(ref.slice("refs/heads/".length));
      if (ref.startsWith("refs/remotes/")) {
        if (ref.endsWith("/" + original)) return null;
        taken.add(ref.split("/").slice(3).join("/"));
      }
    }
    // A branch named search/api also occupies search in Git's ref namespace.
    for (const name of taken) {
      const slash = name.indexOf("/");
      if (slash > 0) taken.add(name.slice(0, slash));
    }
    let target = desired;
    for (let n = 2; taken.has(target); n++) target = desired + "-" + n;
    const env = await resolveFilterNeutralizationEnv(tree.path);
    if (!(await unchanged(tree, original)) || signal.aborted) return null;
    const result = await runGit(tree.path, ["branch", "-m", "--", original, target], undefined, env);
    return result.exitCode === 0 ? target : null;
  } catch {
    return null;
  }
}
