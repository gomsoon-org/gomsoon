/** What the worktree dialogs send and say. */
import { ARCHIVE_NEEDS_CONFIRMATION } from "@gomsoon/protocol";
import type { CreateWorktreeRequest, WorkspaceRemoval, WorktreeOptions } from "@gomsoon/protocol";

export interface NewWorktreeForm {
  mode: "new" | "existing";
  name: string;
  /** Empty until the user picks one; the default base stands in. */
  base: string;
  existing: string;
}

export function newWorktreeRequest(
  form: NewWorktreeForm,
  options: WorktreeOptions,
): CreateWorktreeRequest | null {
  if (form.mode === "existing") {
    return form.existing ? { branch: { kind: "existing", name: form.existing } } : null;
  }
  const base = form.base || options.defaultBase || options.remote[0] || options.local[0];
  const name = form.name.trim();
  const choice = name ? { name } : { suggestedName: options.suggestedName };
  return { branch: { kind: "new", ...choice, base } };
}

export function existingBranches({ local, remote }: WorktreeOptions): string[] {
  const known = new Set(local);
  // `origin/topic` checks out `topic`, which is already listed.
  return [...local, ...remote.filter((name) => !known.has(name.slice(name.indexOf("/") + 1)))];
}

export interface Risk {
  title: string;
  lines: string[];
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * What the dialog shows when an archive did not go through and the workspace looks different
 * now. A removal that failed half way says why; a refusal only that things changed.
 */
export function failedArchive(removal: WorkspaceRemoval, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const refused = message === ARCHIVE_NEEDS_CONFIRMATION;
  return { removal, changed: refused, failure: refused ? null : message };
}

export function removalText(removal: WorkspaceRemoval, repository: string) {
  const { removesFolder, branch, commits, keptReason, chats } = removal;
  const risks: Risk[] = [];
  let loses = false;
  const lose = (title: string, lines: string[] = []) => {
    loses = true;
    risks.push({ title, lines });
  };

  if (removesFolder) {
    const files = [...removal.changed, ...removal.untracked.map((file) => `${file} (new)`)];
    if (files.length > 0) {
      lose(`${count(files.length, "file is", "files are")} not committed`, files);
    }
    if (commits.count > 0) {
      const more = commits.count - commits.subjects.length;
      const lines = more > 0 ? [...commits.subjects, `and ${more} more`] : commits.subjects;
      const one = commits.count === 1;
      const pushed = count(commits.count, "commit is", "commits are") + " not pushed";
      if (branch) {
        const kept = one ? "it stays" : "they stay";
        risks.push({ title: `${pushed} (${kept} on the branch)`, lines });
      } else {
        // The daemon keeps a ref to them, so they are not among what is lost.
        const it = one ? "it" : "them";
        const on = one ? "is" : "are";
        risks.push({ title: `${pushed} and ${on} on no branch (Gomsoon keeps a ref to ${it})`, lines });
      }
    }
    if (removal.operation) lose(`A ${removal.operation} is not finished`);
    if (removal.submodules.length > 0) {
      lose(count(removal.submodules.length, "submodule", "submodules"), removal.submodules);
    }
    if (removal.repositories.length > 0) {
      const found = removal.repositories.length;
      lose(count(found, "other git repository is inside", "other git repositories are inside"), removal.repositories);
    }
  }
  if (removal.runningChats > 0) {
    const running = count(removal.runningChats, "agent is", "agents are");
    risks.push({ title: `${running} still running here and will be stopped`, lines: [] });
  }
  if (removal.runningTerminals > 0) {
    const running = count(removal.runningTerminals, "terminal is", "terminals are");
    risks.push({ title: `${running} running here and will be closed`, lines: [] });
  }

  const footer: string[] = [];
  if (removesFolder) {
    if (removal.changed.length || removal.untracked.length) footer.push("Restore cannot recover uncommitted changes or new files.");
    if (branch) footer.push(`The branch ${branch} and its commits stay in ${repository}.`);
    if (chats > 0) footer.push(`${count(chats, "chat is", "chats are")} archived.`);
  } else if (chats > 0) {
    footer.push(`${count(chats, "chat is", "chats are")} hidden until the folder is opened again.`);
  }

  const named = branch ? `“${branch}”` : null;
  return {
    title: removesFolder
      ? named
        ? `Remove the worktree ${named}?`
        : "Remove this worktree?"
      : `Remove ${named ?? "this folder"} from the list?`,
    lead: removal.teardown
      ? loses
        ? "If you delete the folder, these changes will be lost:"
        : "If you delete the folder, it cannot be recovered."
      : removesFolder
      ? loses
        ? "The folder is deleted. This cannot be undone for:"
        : "The folder is deleted."
      : ["The folder stays on disk.", keptReason].filter(Boolean).join(" "),
    risks,
    footer: footer.join(" "),
    action: removesFolder ? "Delete folder" : "Remove from list",
  };
}
