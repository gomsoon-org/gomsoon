/**
 * Where a folder stands in git, read from git's own files: cheap enough to do for every
 * workspace each time they are listed.
 */
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { WorkspaceGit } from "@gomsoon/protocol";

export function repositoryName(commonDir: string): string {
  if (basename(commonDir) === ".git") return basename(dirname(commonDir));
  return basename(commonDir).replace(/\.git$/, "");
}

export function describeGit(cwd: string): WorkspaceGit | undefined {
  const start = resolve(cwd);
  try {
    for (let folder = start; ; folder = dirname(folder)) {
      const dotGit = join(folder, ".git");
      const found = statSync(dotGit, { throwIfNoEntry: false });
      if (found) return describe(folder, dotGit, found.isDirectory(), folder === start);
      if (folder === dirname(folder)) return undefined;
    }
  } catch {
    // A folder that cannot be read is shown without a branch.
    return undefined;
  }
}

function describe(folder: string, dotGit: string, isFolder: boolean, root: boolean): WorkspaceGit | undefined {
  let gitDir = dotGit;
  let commonDir = dotGit;
  let linked = false;
  if (!isFolder) {
    const target = /^gitdir: (.+?)\r?$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
    if (!target) return undefined;
    gitDir = resolve(folder, target);
    // Git cannot read a checkout whose own folder is gone, as when its repository was moved.
    if (!statSync(gitDir, { throwIfNoEntry: false })) return undefined;
    // Only a linked worktree names a shared folder; a submodule's git folder stands alone.
    const shared = optional(join(gitDir, "commondir"));
    linked = shared !== null;
    commonDir = shared === null ? gitDir : resolve(gitDir, shared.replace(/\r?\n$/, ""));
  }
  const branch = /^ref: refs\/heads\/(.+?)\r?$/m.exec(optional(join(gitDir, "HEAD")) ?? "")?.[1] ?? null;
  return {
    repositoryId: commonDir,
    repository: repositoryName(commonDir),
    // Repositories storing refs as reftables keep this placeholder in HEAD.
    branch: branch === ".invalid" ? null : branch,
    root,
    linked,
  };
}

function optional(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}
