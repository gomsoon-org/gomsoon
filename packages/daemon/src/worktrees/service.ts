/** Worktree workspaces: making them, saying what archiving would cost, and archiving them. */
import { createHash, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import type {
  CreateWorktreeRequest,
  WorkspaceRecord,
  WorkspaceRemoval,
  WorkspaceSetupDecision,
  WorktreeOptions,
  WorktreeSetup,
} from "@gomsoon/protocol";
import { WORKSPACE_NOT_FOUND } from "@gomsoon/protocol";
import type { ChatRuntimeManager } from "../chat/chat-runtime.js";
import type { SessionImportService } from "../sessions/session-importer.js";
import { resolveDefaultShell, type PtyTerminalManager } from "../terminal/pty-manager.js";
import {
  createWorktree,
  discardWorktree,
  type CreatedWorktree,
  type CreateWorktreeInput,
} from "./create.js";
import { describeGit } from "./describe.js";
import { BranchExistsError, BranchInUseError, NotConfirmedError, WorktreeError } from "./errors.js";
import { copyIncluded, INCLUDE_FILE } from "./include.js";
import { holdsWork, repositoriesAtRisk, type Inspection } from "./inspect.js";
import { renamePlaceholder } from "./auto-name.js";
import { randomBranchName } from "./names.js";
import type { RemovingFolders } from "./removing.js";
import { examineWorktree, removeWorktree, type OwnedWorktree } from "./remove.js";
import { listBranches, listWorktrees, mustGit } from "./repository.js";
import { CONFIG_FILE, readSetup, SetupApprovals, setupScript, type SetupCommands } from "./setup.js";

/** How often checkouts are looked at for a branch switched by an agent or a terminal. */
const BRANCH_CHECK_MS = 3_000;
/** A killed shell and its children need a moment before the folder is looked at again. */
const TERMINAL_EXIT_MS = 500;

export class WorktreeRequestError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "WorktreeRequestError";
  }
}

export interface WorktreeServiceDeps {
  homeDir: string;
  workspaces: SessionImportService;
  chat: Pick<ChatRuntimeManager, "listSessions" | "isBusy" | "cancelTurn">;
  /** Whether a chat still waits to hear from agents it started. */
  isAwaiting: (sessionId: string) => boolean;
  /** Ends what a chat still waits to hear, so that it takes no turn on its own later. */
  stopWaiting: (sessionId: string) => Promise<void>;
  /** Archives a chat whose folder is gone. */
  archiveChat: (sessionId: string) => Promise<void>;
  terminals: Pick<PtyTerminalManager, "list" | "create" | "kill" | "exited">;
  /** Where the folders being removed are written down, for whatever could start work in one. */
  removing: RemovingFolders;
  /** Whether setup commands could write into a shared project, so must not run as the host. */
  refusesSetup?: (place: SetupPlace) => boolean;
}

/** Where setup commands run, and the repository whose main checkout they are handed. */
export interface SetupPlace {
  folder: string;
  repository: string;
}

/** Setup commands from the moment they are accepted until their shell ends. */
export interface RunningSetup extends SetupPlace {
  ended: Promise<void>;
}

export interface CreatedWorkspace {
  workspace: WorkspaceRecord;
  /** False when the branch was already checked out and that folder was opened instead. */
  created: boolean;
  setup: WorktreeSetup;
  warnings: string[];
}

export type ArchiveResult =
  | { status: "archived"; removedFolder: boolean; keptReason?: string }
  | { status: "blocked"; removal: WorkspaceRemoval };

export class WorktreeService {
  private readonly root: string;
  private readonly approvals: SetupApprovals;
  private readonly archiving = new Set<string>();
  /** Workspaces still being made, or whose setup question is being answered. */
  private readonly deciding = new Set<string>();
  private readonly setups = new Set<RunningSetup>();
  private closed = false;
  private readonly naming = new Map<string, AbortController>();
  private readonly watcher: NodeJS.Timeout;
  private branches: string;

  constructor(private readonly deps: WorktreeServiceDeps) {
    this.root = join(deps.homeDir, "worktrees");
    this.approvals = new SetupApprovals(deps.homeDir);
    this.branches = this.readBranches();
    this.watcher = setInterval(() => {
      const next = this.readBranches();
      if (next === this.branches) return;
      this.branches = next;
      deps.workspaces.announce();
    }, BRANCH_CHECK_MS);
    this.watcher.unref();
  }

  close(): void {
    this.closed = true;
    clearInterval(this.watcher);
    for (const job of this.naming.values()) job.abort();
  }

  runningSetups(): RunningSetup[] {
    return [...this.setups];
  }

  /**
   * Counts the setup commands of a workspace as running, or says they may not. One step, so that
   * sharing cannot begin in between. Gives back what ends the count.
   */
  private claimSetup(record: WorkspaceRecord): (() => void) | undefined {
    const place = { folder: record.cwd, repository: record.worktree!.commonDir };
    if (this.deps.refusesSetup?.(place)) return undefined;
    let ended!: () => void;
    const setup = { ...place, ended: new Promise<void>((resolve) => (ended = resolve)) };
    this.setups.add(setup);
    return () => {
      this.setups.delete(setup);
      ended();
    };
  }

  private readBranches(): string {
    return JSON.stringify(this.deps.workspaces.listWorkspaces().map((w) => [w.id, w.git?.branch]));
  }

  /** The workspace, unless it is unknown or archived. */
  workspace(workspaceId: string): WorkspaceRecord {
    const record = this.deps.workspaces.getWorkspace(workspaceId);
    if (!record || record.archivedAt) throw new WorktreeRequestError(404, WORKSPACE_NOT_FOUND);
    return record;
  }

  async options(workspaceId: string): Promise<WorktreeOptions> {
    const { cwd } = this.workspace(workspaceId);
    const branches = await listBranches(cwd);
    const open = new Set(this.deps.workspaces.listWorkspaces().map((w) => w.cwd));
    const worktrees = (await listWorktrees(cwd))
      .filter((w) => !w.main && !w.missing && !open.has(w.path))
      .map(({ path, branch }) => ({ path, branch }));
    let suggestedName = randomBranchName();
    while (branches.local.includes(suggestedName)) suggestedName = randomBranchName();
    return {
      ...branches,
      suggestedName,
      repository: describeGit(cwd)?.repository ?? basename(cwd),
      worktrees,
    };
  }

  /** `folder` is any folder of the repository the worktree is for. */
  async create(folder: string, request: CreateWorktreeRequest): Promise<CreatedWorkspace> {
    const source = (await mustGit(folder, ["rev-parse", "--show-toplevel"]).catch(() => {
      throw new WorktreeRequestError(400, `${folder} is not inside a git checkout`);
    })).replace(/\n$/, "");
    const id = `ws-${randomUUID()}`;
    let made: CreatedWorktree;
    try {
      made = await this.make(source, id, request);
    } catch (error) {
      if (!(error instanceof BranchInUseError)) throw error;
      const opened = await this.deps.workspaces.createWorkspace({ cwd: error.path });
      const workspace = { ...opened.workspace, git: describeGit(opened.workspace.cwd) };
      return { workspace, created: false, setup: { status: "none" }, warnings: [] };
    }

    let setup: SetupCommands | null = null;
    const warnings: string[] = [];
    try {
      const own = await readSetup(made.path);
      setup = (own === undefined ? await readSetup(source) : own) ?? null;
    } catch (error) {
      warnings.push(`${CONFIG_FILE} was ignored: ${(error as Error).message}`);
    }
    const worktree = { commonDir: made.commonDir, base: made.base, baseCommit: made.baseCommit };
    // Claimed while it is decided here, so that an answer cannot start the commands as well.
    this.deciding.add(id);
    try {
      let workspace: WorkspaceRecord;
      try {
        workspace = await this.deps.workspaces.addWorktreeWorkspace({
          id,
          name: made.branch,
          ...(request.branch.kind === "new" && !request.branch.name ? { pendingBranch: made.branch } : {}),
          cwd: made.path,
          worktree: setup ? { ...worktree, pendingSetup: setup } : worktree,
        });
      } catch (error) {
        // No worktree is left behind that no workspace knows of.
        await discardWorktree(source, made).catch((left: Error) => {
          throw new WorktreeError(`${(error as Error).message}. ${left.message}`);
        });
        throw error;
      }
      try {
        warnings.push(...(await copyIncluded(source, made.path)).warnings);
      } catch (error) {
        warnings.push(`Files listed in ${INCLUDE_FILE} were not copied: ${(error as Error).message}`);
      }
      let state: WorktreeSetup = setup ? { status: "needs_approval", ...setup } : { status: "none" };
      if (setup) {
        try {
          if (await this.approvals.has(made.commonDir, setup.hash)) {
            const release = this.claimSetup(workspace);
            if (release) ({ workspace, state } = await this.runSetup(workspace, release));
          }
        } catch (error) {
          warnings.push(`Setup commands were not started: ${(error as Error).message}`);
        }
      }
      return { workspace: { ...workspace, git: describeGit(made.path) }, created: true, setup: state, warnings };
    } finally {
      this.deciding.delete(id);
    }
  }

  private async make(
    cwd: string,
    ownerId: string,
    { branch }: CreateWorktreeRequest,
  ): Promise<CreatedWorktree> {
    const input = (wanted: CreateWorktreeInput["branch"]): CreateWorktreeInput => ({
      cwd,
      root: this.root,
      branch: wanted,
      ownerId,
      isTaken: (path) => this.deps.workspaces.knowsFolder(path),
    });
    if (branch.kind === "existing" || branch.name) {
      return createWorktree(input(branch as CreateWorktreeInput["branch"]));
    }
    if (branch.suggestedName) {
      return createWorktree(input({ ...branch, name: branch.suggestedName }));
    }
    for (let attempt = 1; ; attempt++) {
      try {
        return await createWorktree(input({ ...branch, name: randomBranchName() }));
      } catch (error) {
        if (!(error instanceof BranchExistsError) || attempt === 20) throw error;
      }
    }
  }

  async prepareBranchNaming(workspaceId: string) {
    const record = await this.deps.workspaces.claimNamingAttempt(workspaceId);
    if (!record?.pendingBranch) return null;
    const tree = ownedWorktree(record);
    if (!tree) return null;
    const original = record.pendingBranch;
    return (generate: (signal: AbortSignal) => Promise<string>) => {
      if (this.closed || this.deps.removing.has(tree.path)) return;
      const current = this.deps.workspaces.getWorkspace(workspaceId);
      if (!current || current.archivedAt) return;
      const job = new AbortController();
      this.naming.set(workspaceId, job);
      void renamePlaceholder(tree, original, () => generate(job.signal), job.signal)
        .then(async (name) => {
          if (!name || job.signal.aborted) return;
          // A workspace the user has already renamed keeps that label.
          if (!(await this.deps.workspaces.renameWorkspace(workspaceId, name, original))) {
            this.deps.workspaces.announce();
          }
        })
        .catch(() => console.warn("Could not update the workspace label after a branch rename"))
        .finally(() => this.naming.delete(workspaceId));
    };
  }

  async decideSetup(workspaceId: string, decision: WorkspaceSetupDecision): Promise<WorktreeSetup> {
    const record = this.workspace(workspaceId);
    const pending = record.worktree?.pendingSetup;
    const stale = !record.worktree || !pending || pending.hash !== decision.hash;
    // Claimed before anything yields, so that two answers cannot start the commands twice.
    if (stale || this.deciding.has(workspaceId)) {
      throw new WorktreeRequestError(409, "These commands are no longer waiting");
    }
    this.deciding.add(workspaceId);
    try {
      if (!decision.run) {
        const { pendingSetup: _done, ...worktree } = record.worktree!;
        await this.deps.workspaces.setWorktree(workspaceId, worktree);
        return { status: "none" };
      }
      const release = this.claimSetup(record);
      if (!release) {
        throw new WorktreeRequestError(409, "Setup commands cannot run in a shared project yet");
      }
      try {
        await this.approvals.allow(record.worktree!.commonDir, pending!.hash);
        return (await this.runSetup(record, release)).state;
      } catch (error) {
        release();
        throw new WorktreeRequestError(
          409,
          `Setup commands could not be started: ${(error as Error).message}`,
        );
      }
    } finally {
      this.deciding.delete(workspaceId);
    }
  }

  /** Cleared before the commands start, so they cannot run twice; put back if they do not. */
  private async runSetup(record: WorkspaceRecord, release: () => void) {
    const { pendingSetup, ...worktree } = record.worktree!;
    try {
      const workspace = (await this.deps.workspaces.setWorktree(record.id, worktree)) ?? record;
      try {
        const { state, ended } = await this.startSetup(record, pendingSetup!.commands);
        void ended.then(release);
        return { workspace, state };
      } catch (error) {
        await this.deps.workspaces.setWorktree(record.id, record.worktree);
        throw error;
      }
    } catch (error) {
      release();
      throw error;
    }
  }

  private async startSetup(record: WorkspaceRecord, commands: string[]) {
    const source = (await listWorktrees(record.cwd))[0]?.path ?? record.cwd;
    const preferred = resolveDefaultShell();
    const terminal = this.deps.terminals.create({
      workspaceId: record.id,
      cwd: record.cwd,
      // The script is POSIX; other shells would not read it.
      shell: /\/(ba|z)?sh$/.test(preferred) ? preferred : "/bin/sh",
      script: setupScript(commands),
      env: {
        ...process.env,
        GOMSOON_SOURCE_CHECKOUT_PATH: source,
        GOMSOON_WORKTREE_PATH: record.cwd,
        GOMSOON_BRANCH_NAME: describeGit(record.cwd)?.branch ?? "",
      },
    });
    const state: WorktreeSetup = { status: "running", terminalId: terminal.id };
    // Asked for at once: a terminal that is closed later can no longer be asked about.
    return { state, ended: this.deps.terminals.exited(terminal.id) };
  }

  /** The workspaces whose folders would go with this one. */
  affected(workspaceId: string): WorkspaceRecord[] {
    const record = this.workspace(workspaceId);
    if (!record.worktree) return [record];
    return this.deps.workspaces
      .listWorkspaces()
      .filter((w) => w.cwd === record.cwd || w.cwd.startsWith(`${record.cwd}/`));
  }

  /**
   * What goes with these workspaces. When `folder` is to be deleted, so does whatever runs
   * under it, even for a workspace that was taken off the list.
   */
  private activity(workspaces: WorkspaceRecord[], folder?: string) {
    const ids = new Set(workspaces.map((w) => w.id));
    const inside = (cwd: string) =>
      folder !== undefined && (cwd === folder || cwd.startsWith(`${folder}/`));
    const goes = (item: { workspaceId: string; cwd: string }) =>
      ids.has(item.workspaceId) || inside(item.cwd);
    // A plain folder keeps its terminals; a worktree's go with it.
    const worktrees = new Set(
      workspaces.filter((w) => w.worktree || describeGit(w.cwd)?.linked).map((w) => w.id),
    );
    const loaded = this.deps.chat.listSessions().filter(goes);
    const imported = this.deps.workspaces.listImportedSessions().filter(goes);
    return {
      // An imported chat that was never opened is only in the second list.
      chats: [...new Set([...loaded.map((s) => s.sessionId), ...imported.map((s) => s.id)])],
      // A chat that waits for agents it started is at work too.
      runningChats: loaded
        .map((s) => s.sessionId)
        .filter((id) => this.deps.chat.isBusy(id) || this.deps.isAwaiting(id)),
      runningTerminals: this.deps.terminals
        .list()
        .filter((t) => (worktrees.has(t.workspaceId) || inside(t.cwd)) && t.status === "running")
        .map((t) => t.id),
    };
  }

  /** `removal`, for whoever asks from outside: one under way is not yet done. */
  async shownRemoval(workspaceId: string): Promise<WorkspaceRemoval> {
    if (this.archiving.has(workspaceId)) {
      throw new WorktreeRequestError(409, "This workspace is being removed");
    }
    return this.removal(workspaceId);
  }

  async removal(workspaceId: string): Promise<WorkspaceRemoval> {
    const record = this.workspace(workspaceId);
    let found: Inspection | null = null;
    let keptReason: string | undefined;
    const owned = ownedWorktree(record);
    if (owned) {
      try {
        found = await examineWorktree(owned);
      } catch (error) {
        if (!(error instanceof WorktreeError)) throw error;
        keptReason = error.message;
      }
    }
    const active = this.activity(this.affected(workspaceId), found ? record.cwd : undefined);
    const running = createHash("sha256")
      .update(JSON.stringify([active.runningChats, active.runningTerminals]))
      .digest("hex")
      .slice(0, 16);
    const busy = active.runningChats.length + active.runningTerminals.length > 0;
    return {
      removesFolder: found !== null,
      keptReason,
      needsConfirmation: busy || keptReason !== undefined || (found !== null && holdsWork(found)),
      confirmation: `${found?.fingerprint ?? "keep"}.${running}`,
      // A branch with no commit yet does not exist, so nothing can be said to stay on it.
      branch: found ? (found.head ? found.branch : null) : (describeGit(record.cwd)?.branch ?? null),
      changed: found?.changed ?? [],
      untracked: found?.untracked ?? [],
      commits: found?.unpushed ?? { count: 0, subjects: [] },
      operation: found?.operation ?? null,
      submodules: found?.submodules ?? [],
      repositories: found ? repositoriesAtRisk(found) : [],
      runningChats: active.runningChats.length,
      runningTerminals: active.runningTerminals.length,
      chats: active.chats.length,
    };
  }

  /**
   * Takes a workspace out of the lists, and deletes its folder when Gomsoon made it. Work
   * that would be lost stops this unless `confirm` matches what was shown, or `force` is set.
   */
  async archive(
    workspaceId: string,
    { confirm, force }: { confirm?: string; force?: boolean } = {},
  ): Promise<ArchiveResult> {
    if (this.archiving.has(workspaceId)) {
      throw new WorktreeRequestError(409, "This workspace is already being archived");
    }
    if (this.deciding.has(workspaceId)) {
      throw new WorktreeRequestError(409, "This workspace is still being set up");
    }
    this.archiving.add(workspaceId);
    let release: (() => void) | undefined;
    try {
      // Held before the folder is looked at, so that nothing starts work in it from here on.
      const asked = this.workspace(workspaceId);
      if (asked.worktree) release = this.deps.removing.hold(asked.cwd);
      const removal = await this.removal(workspaceId);
      if (!force && removal.needsConfirmation && confirm !== removal.confirmation) {
        return { status: "blocked", removal };
      }
      const record = this.workspace(workspaceId);
      const affected = this.affected(workspaceId);
      // Someone who agreed to keep the folder has not agreed to lose it.
      const remove = removal.removesFolder && !confirm?.startsWith("keep.");
      const gone = remove ? affected : [record];
      await this.stop(gone, remove ? record.cwd : undefined);
      for (const { id } of gone) this.naming.get(id)?.abort();
      if (remove) {
        try {
          await removeWorktree(ownedWorktree(record)!, {
            confirmed: confirm?.split(".")[0],
            force,
            mayDiscard: (found) => !holdsWork(found),
          });
        } catch (error) {
          if (!(error instanceof NotConfirmedError)) throw error;
          return { status: "blocked", removal: await this.removal(workspaceId) };
        }
      }
      // Listed until its folder is gone, so that quitting half way does not hide what is left.
      for (const { id } of gone) await this.deps.workspaces.archiveWorkspace(id);
      // The folder is gone by now: one chat that cannot be archived must not stop the others.
      if (remove) {
        const { chats } = this.activity(gone, record.cwd);
        for (const result of await Promise.allSettled(chats.map(this.deps.archiveChat))) {
          if (result.status === "rejected") console.warn("Could not archive a chat:", result.reason);
        }
      }
      return { status: "archived", removedFolder: remove, keptReason: removal.keptReason };
    } finally {
      release?.();
      this.archiving.delete(workspaceId);
    }
  }

  private async stop(workspaces: WorkspaceRecord[], folder?: string): Promise<void> {
    const { chats, runningTerminals } = this.activity(workspaces, folder);
    // Only for those still waiting: stopping also drops what is kept for a chat that is not.
    const waiting = chats.filter((id) => this.deps.isAwaiting(id));
    await Promise.all(waiting.map((id) => this.deps.stopWaiting(id)));
    // Also the idle ones: a message may still be reading its files.
    await Promise.all(chats.map((id) => this.deps.chat.cancelTurn(id)));
    for (const id of runningTerminals) this.deps.terminals.kill(id);
    if (runningTerminals.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, TERMINAL_EXIT_MS));
    }
  }
}

function ownedWorktree({ id, cwd, worktree }: WorkspaceRecord): OwnedWorktree | null {
  if (!worktree) return null;
  const { commonDir, base, baseCommit } = worktree;
  return { path: cwd, commonDir, ownerId: id, base, baseCommit };
}
