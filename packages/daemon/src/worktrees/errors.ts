import type { Inspection } from "./inspect.js";

/** Every message here is shown to the user or to the agent that asked. */
export class WorktreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidBranchError extends WorktreeError {}

export class BranchExistsError extends WorktreeError {
  constructor(branch: string) {
    super(`A branch named ${branch} already exists`);
  }
}

export class BranchInUseError extends WorktreeError {
  constructor(
    branch: string,
    /** The folder that has the branch checked out. */
    readonly path: string,
  ) {
    super(`${branch} is already checked out in ${path}`);
  }
}

export class NotARepositoryError extends WorktreeError {
  constructor(folder: string) {
    super(`${folder} is not inside a git repository`);
  }
}

/** Git could not say what is in the folder, so it must be treated as holding work. */
export class WorktreeUnreadableError extends WorktreeError {
  constructor(folder: string, reason: string) {
    super(`Could not check ${folder} for unsaved work: ${reason}`);
  }
}

export class NotOwnedError extends WorktreeError {
  constructor(folder: string) {
    super(`${folder} is not a worktree Gomsoon made for this workspace, so it is left alone`);
  }
}

export class WorktreeLockedError extends WorktreeError {
  constructor(folder: string) {
    super(`${folder} is locked with git worktree lock. Unlock it first.`);
  }
}

export class NestedWorktreeError extends WorktreeError {
  constructor(
    folder: string,
    readonly worktrees: string[],
  ) {
    super(`${folder} has other worktrees inside it: ${worktrees.join(", ")}. Move or remove them first.`);
  }
}

export class RepositoryInUseError extends WorktreeError {
  constructor(folder: string, worktrees: string[]) {
    const who = worktrees.length > 0
      ? `these worktrees depend on: ${worktrees.join(", ")}. Check them first.`
      : "something outside it may depend on, which cannot be confirmed now.";
    super(`${folder} holds a repository that ${who}`);
  }
}

export class NotConfirmedError extends WorktreeError {
  constructor(readonly inspection: Inspection) {
    super("The worktree holds work that removing it would delete");
  }
}

export class RemoveFailedError extends WorktreeError {}
