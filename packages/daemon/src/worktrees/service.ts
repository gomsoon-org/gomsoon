/** Worktree workspaces: making them, saying what archiving would cost, and archiving them. */
import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import type {
  CreateWorktreeRequest,
  TeardownDecision,
  WorkspaceRecord,
  WorkspaceRemoval,
  WorkspaceSetupDecision,
  WorktreeOptions,
  WorktreeSetup,
} from "@gomsoon/protocol";
import { WORKSPACE_NOT_FOUND } from "@gomsoon/protocol";
import type { ChatRuntimeEvent, ChatRuntimeManager } from "../chat/chat-runtime.js";
import type { SessionImportService } from "../sessions/session-importer.js";
import { resolveDefaultShell, type PtyTerminalManager } from "../terminal/pty-manager.js";
import {
  createWorktree,
  discardWorktree,
  type CreatedWorktree,
  type CreateWorktreeInput,
} from "./create.js";
import { describeGit, repositoryName } from "./describe.js";
import { BranchExistsError, BranchInUseError, NotConfirmedError, WorktreeError } from "./errors.js";
import { copyIncluded, INCLUDE_FILE, type IncludedFiles } from "./include.js";
import { holdsWork, repositoriesAtRisk, type Inspection } from "./inspect.js";
import { renamePlaceholder } from "./auto-name.js";
import { randomBranchName } from "./names.js";
import { isWithin, type RemovingFolders } from "./removing.js";
import { assertOwned, examineWorktree, removeWorktree, type OwnedWorktree } from "./remove.js";
import { RemoteSync } from "./remote-sync.js";
import { commonDirOf, listBranches, listWorktrees, mainCheckout, mustGit } from "./repository.js";
import { planCleanup, runCleanup } from "./teardown.js";
import { commandHash, CONFIG_FILE, readCommands, CommandApprovals, setupScript, type CommandList } from "./setup.js";

/** How often checkouts are looked at for a branch switched by an agent or a terminal. */
const BRANCH_CHECK_MS = 3_000;
/** A killed shell and its children need a moment before the folder is looked at again. */
const TERMINAL_EXIT_MS = 500;

function setupFailure(error: unknown): string {
  return `Setup commands could not be started: ${error instanceof Error ? error.message : String(error)}`;
}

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
  chat: Pick<ChatRuntimeManager, "listSessions" | "isBusy" | "stopForArchive">;
  /** Whether a chat still waits to hear from agents it started. */
  isAwaiting: (sessionId: string) => boolean;
  /** Ends what a chat still waits to hear, so that it takes no turn on its own later. */
  stopWaiting: (sessionId: string) => Promise<void>;
  restoreChat: (id: string) => Promise<void>;
  /** Archives a chat whose folder is gone. */
  archiveChat: (sessionId: string) => Promise<void>;
  terminals: Pick<PtyTerminalManager, "list" | "create" | "kill" | "exited">;
  /** Where the folders being removed are written down, for whatever could start work in one. */
  removing: RemovingFolders;
  /** Whether setup commands could write into a shared project, so must not run as the host. */
  refusesSetup?: (place: SetupPlace) => boolean;
  /** What shared projects have to say about new and removed worktrees. */
  team?: SharedTrees;
}

export interface SharedTrees {
  /**
   * Adds a new worktree to the shared projects of its repository, before its
   * workspace is listed. `files` are what it may take from `source`: copied and
   * confirmed before the listing, as members can reach it from then on.
   * `announce` then tells them.
   */
  adopt(
    workspaceId: string, path: string, repository: string, from: { source: string; base?: string | null },
  ): Promise<{
    announce(): Promise<void>;
    warnings: string[];
    files?: IncludedFiles & { confirm(): Promise<{ warnings: string[] }>; discard(): Promise<void> };
  }>;
  /** Whether team work keeps these workspaces, and `folder` when it goes, from being taken away. */
  held(workspaceIds: string[], folder?: string): Promise<boolean>;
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
  private readonly cleanupApprovals: CommandApprovals;
  private readonly approvals: CommandApprovals;
  private readonly archiving = new Set<string>();
  /** Workspaces still being made, or whose setup question is being answered. */
  private readonly deciding = new Set<string>();
  private readonly setups = new Set<RunningSetup>();
  private closed = false;
  private readonly naming = new Map<string, AbortController>();
  private readonly namingTasks = new Set<Promise<void>>();
  private readonly remoteSync = new RemoteSync();
  private readonly busySessions = new Set<string>();
  private readonly watcher: NodeJS.Timeout;
  private branches: string;
  private readonly branchListeners = new Set<() => void>();

  constructor(private readonly deps: WorktreeServiceDeps) {
    this.root = join(deps.homeDir, "worktrees");
    this.cleanupApprovals = new CommandApprovals(deps.homeDir, "teardown");
    this.approvals = new CommandApprovals(deps.homeDir);
    this.branches = this.readBranches();
    this.watcher = setInterval(() => {
      const next = this.readBranches();
      if (next === this.branches) return;
      this.branches = next;
      deps.workspaces.announce();
      for (const listener of this.branchListeners) listener();
    }, BRANCH_CHECK_MS);
    this.watcher.unref();
  }

  onBranchesChanged(listener: () => void): () => void {
    this.branchListeners.add(listener);
    return () => { this.branchListeners.delete(listener); };
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.watcher);
    this.branchListeners.clear();
    for (const job of this.naming.values()) job.abort();
    this.busySessions.clear();
    await Promise.allSettled([this.remoteSync.close(), ...this.namingTasks]);
  }

  /** Refreshes the remote base ref when a worktree chat finishes a turn, avoiding periodic polling. */
  onChatEvent(event: ChatRuntimeEvent): void {
    if (this.closed || event.type !== "chat_session_updated") return;
    const { session } = event;
    const busy = session.status === "running" || Boolean(session.activeTurnId);
    if (busy) {
      this.busySessions.add(session.sessionId);
      return;
    }
    if (!this.busySessions.delete(session.sessionId)) return;
    const record =
      (session.workspaceId ? this.deps.workspaces.getWorkspace(session.workspaceId) : undefined) ??
      this.deps.workspaces.listWorkspaces().find((w) => w.cwd === session.cwd);
    if (!record?.worktree || this.archiving.has(record.id) || this.deps.removing.has(record.cwd)) {
      return;
    }
    void this.remoteSync.refresh(record.cwd, record.worktree.commonDir, record.worktree.base, "background");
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
    return JSON.stringify(
      this.deps.workspaces.listWorkspaces().map((w) => [w.id, Boolean(w.git), w.git?.branch ?? null]),
    );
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
  async create(folder: string, request: CreateWorktreeRequest, forkId?: string): Promise<CreatedWorkspace> {
    const source = (await mustGit(folder, ["rev-parse", "--show-toplevel"]).catch(() => {
      throw new WorktreeRequestError(400, `${folder} is not inside a git checkout`);
    })).replace(/\n$/, "");
    const release = this.countCreation(source, await commonDirOf(source));
    try {
      if (forkId && release.shared) throw new WorktreeRequestError(409, "This project is shared");
      return await this.createFrom(source, request.branch, release.shared, forkId);
    } finally {
      release.done();
    }
  }

  /**
   * Counts a creation under way, so that sharing cannot begin around one that
   * was decided to be personal, and says whether it touches a shared project.
   */
  private countCreation(folder: string, repository: string) {
    const place = { folder, repository };
    let ended!: () => void;
    const creation = { ...place, ended: new Promise<void>((resolve) => (ended = resolve)) };
    this.setups.add(creation);
    // Looked at after it is counted, with nothing awaited in between.
    const shared = this.deps.refusesSetup?.(place) ?? false;
    return {
      shared,
      done: () => {
        this.setups.delete(creation);
        ended();
      },
    };
  }

  private async createFrom(
    source: string,
    branch: CreateWorktreeRequest["branch"],
    shared: boolean,
    id: string = `ws-${randomUUID()}`,
  ): Promise<CreatedWorkspace> {
    const request = { branch };
    let made: CreatedWorktree;
    try {
      made = await this.make(source, id, request, shared);
    } catch (error) {
      if (!(error instanceof BranchInUseError)) throw error;
      const opened = await this.deps.workspaces.createWorkspace({ cwd: error.path });
      const workspace = { ...opened.workspace, git: describeGit(opened.workspace.cwd) };
      return { workspace, created: false, setup: { status: "none" }, warnings: [] };
    }

    let setup: CommandList | null = null;
    const warnings: string[] = [];
    try {
      const own = await readCommands(made.path);
      setup = (own === undefined ? await readCommands(source) : own) ?? null;
    } catch (error) {
      warnings.push(`${CONFIG_FILE} was ignored: ${(error as Error).message}`);
    }
    const worktree = { commonDir: made.commonDir, base: made.base, baseCommit: made.baseCommit };
    // Claimed while it is decided here, so that an answer cannot start the commands as well.
    this.deciding.add(id);
    try {
      let workspace: WorkspaceRecord;
      let adopted: Awaited<ReturnType<SharedTrees["adopt"]>> | undefined;
      const include = async () => {
        try {
          // A shared project is given only what its team already reads.
          const files = shared ? adopted?.files ?? { has: () => false, copy: async () => false } : undefined;
          warnings.push(...(await copyIncluded(source, made.path, files)).warnings);
          warnings.push(...((await adopted?.files?.confirm())?.warnings ?? []));
        } catch (error) {
          warnings.push(`Files listed in ${INCLUDE_FILE} were not copied: ${(error as Error).message}`);
        }
      };
      try {
        if (shared) {
          adopted = await this.deps.team?.adopt(id, made.path, made.commonDir, { source, base: made.base });
          warnings.push(...(adopted?.warnings ?? []));
          // Before the workspace is listed, so that no member sees a copy that is not settled.
          await include();
        }
        const sourceWorkspace = this.deps.workspaces.listWorkspaces().find((w) => w.cwd === source && !w.archivedAt);
        workspace = await this.deps.workspaces.addWorktreeWorkspace({
          id,
          name: made.branch,
          ...(request.branch.kind === "new" && !request.branch.name ? { pendingBranch: made.branch } : {}),
          ...(sourceWorkspace?.sandboxMode ? { sandboxMode: sourceWorkspace.sandboxMode } : {}),
          cwd: made.path,
          worktree: setup ? { ...worktree, pendingSetup: setup } : worktree,
        });
      } catch (error) {
        // No worktree is left behind that no workspace knows of.
        await adopted?.files?.discard();
        await discardWorktree(source, made).catch((left: Error) => {
          throw new WorktreeError(`${(error as Error).message}. ${left.message}`);
        });
        throw error;
      }
      await adopted?.announce();
      if (!shared) await include();
      let state: WorktreeSetup = setup ? { status: "needs_approval", ...setup } : { status: "none" };
      if (setup) {
        try {
          ({ workspace, state } = await this.runSetup(workspace, "check"));
        } catch (error) {
          workspace = this.deps.workspaces.getWorkspace(workspace.id) ?? workspace;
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
    isolated: boolean,
  ): Promise<CreatedWorktree> {
    const input = (wanted: CreateWorktreeInput["branch"]): CreateWorktreeInput => ({
      cwd,
      root: this.root,
      branch: wanted,
      ownerId,
      isTaken: (path) => this.deps.workspaces.knowsFolder(path),
      isolated,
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
      const task = renamePlaceholder(tree, original, () => generate(job.signal), job.signal)
        .then(async (name) => {
          if (!name || job.signal.aborted) return;
          // A workspace the user has already renamed keeps that label.
          if (!(await this.deps.workspaces.renameWorkspace(workspaceId, name, original))) {
            this.deps.workspaces.announce();
          }
        })
        .catch(() => console.warn("Could not update the workspace label after a branch rename"))
        .finally(() => {
          this.naming.delete(workspaceId);
          this.namingTasks.delete(task);
        });
      this.namingTasks.add(task);
    };
  }

  async decideSetup(workspaceId: string, decision: WorkspaceSetupDecision): Promise<WorktreeSetup> {
    const record = this.workspace(workspaceId);
    const pending = record.worktree?.pendingSetup;
    const stale = !record.worktree || !pending || pending.hash !== decision.hash;
    // Claimed before anything yields, so that two answers cannot start the commands twice.
    if (stale || this.deciding.has(workspaceId) || this.archiving.has(workspaceId)) {
      throw new WorktreeRequestError(409, "These commands are no longer waiting");
    }
    this.deciding.add(workspaceId);
    try {
      if (!decision.run) {
        const { pendingSetup: _done, ...worktree } = record.worktree!;
        await this.deps.workspaces.setWorktree(workspaceId, worktree);
        return { status: "none" };
      }
      try {
        return (await this.runSetup(record, "allow")).state;
      } catch (error) {
        throw new WorktreeRequestError(409, setupFailure(error));
      }
    } finally {
      this.deciding.delete(workspaceId);
    }
  }

  /** Cleared before the commands start, so they cannot run twice; put back if they do not. */
  private async runSetup(record: WorkspaceRecord, approval: "allow" | "check") {
    const { pendingSetup, ...worktree } = record.worktree!;
    const waiting = { workspace: record, state: { status: "needs_approval" as const, ...pendingSetup! } };
    let release: (() => void) | undefined;
    try {
      if (approval === "check" && !(await this.approvals.has(worktree.commonDir, pendingSetup!.hash))) {
        return waiting;
      }
      // Sharing may have started while the saved approval was read.
      release = this.claimSetup(record);
      if (!release) {
        if (approval === "check") return waiting;
        throw new WorktreeRequestError(409, "Setup commands cannot run in a shared project yet");
      }
      if (approval === "allow") await this.approvals.allow(worktree.commonDir, pendingSetup!.hash);
      const workspace = (await this.deps.workspaces.setWorktree(record.id, worktree)) ?? record;
      const { state, ended } = await this.startSetup(record, pendingSetup!.commands);
      void ended.then(release, release);
      return { workspace, state };
    } catch (error) {
      release?.();
      await this.deps.workspaces.setWorktree(record.id, {
        ...worktree,
        pendingSetup: { ...pendingSetup!, startError: setupFailure(error) },
      });
      throw error;
    }
  }

  private async commandOptions(record: WorkspaceRecord) {
    const source = (await mainCheckout(record.cwd)) ?? record.cwd;
    const preferred = resolveDefaultShell();
    return {
      // The script is POSIX; other shells would not read it.
      shell: /\/(ba|z)?sh$/.test(preferred) ? preferred : "/bin/sh",
      env: {
        ...process.env,
        GOMSOON_SOURCE_CHECKOUT_PATH: source,
        GOMSOON_WORKTREE_PATH: record.cwd,
        GOMSOON_BRANCH_NAME: describeGit(record.cwd)?.branch ?? "",
      },
    };
  }

  private async startSetup(record: WorkspaceRecord, commands: string[]) {
    const terminal = this.deps.terminals.create({
      workspaceId: record.id,
      cwd: record.cwd,
      purpose: "setup",
      script: setupScript(commands),
      ...(await this.commandOptions(record)),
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
      .filter((w) => isWithin(w.cwd, record.cwd));
  }

  /**
   * What goes with these workspaces. When `folder` is to be deleted, so does whatever runs
   * under it, even for a workspace that was taken off the list.
   */
  private activity(workspaces: WorkspaceRecord[], folder?: string) {
    const ids = new Set(workspaces.map((w) => w.id));
    const inside = (cwd: string) =>
      folder !== undefined && isWithin(cwd, folder);
    const goes = (item: { workspaceId: string; cwd: string }) =>
      ids.has(item.workspaceId) || inside(item.cwd);
    // A plain folder keeps its terminals; a worktree's go with it.
    const worktrees = new Set(
      workspaces.filter((w) => w.worktree || describeGit(w.cwd)?.linked).map((w) => w.id),
    );
    const loaded = this.deps.chat.listSessions().filter(goes);
    const imported = this.deps.workspaces.listImportedSessions().filter(goes);
    const owners = new Map(imported.map(s => [s.id, s.workspaceId]));
    for (const session of loaded) owners.set(session.sessionId, session.workspaceId);
    return {
      // An imported chat that was never opened is only in the second list.
      chats: [...owners.keys()],
      owners,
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

  async removal(workspaceId: string, agent = false): Promise<WorkspaceRemoval> {
    const record = this.workspace(workspaceId);
    let found: Inspection | null = null;
    let keptReason: string | undefined;
    const owned = ownedWorktree(record);
    if (owned) {
      try {
        found = await examineWorktree(owned);
        if (
          found &&
          found.unpushed.count > 0 &&
          (await this.remoteSync.refresh(owned.path, owned.commonDir, owned.base, "archive"))
        ) {
          found = await examineWorktree(owned);
        }
      } catch (error) {
        if (!(error instanceof WorktreeError)) throw error;
        keptReason = error.message;
      }
    }
    const teardown = found ? await planCleanup(record) : undefined;
    const cleanupKey = teardown
      ? createHash("sha256").update(JSON.stringify([workspaceId, teardown, record.worktree?.teardownAttempt?.id])).digest("hex")
      : null;
    const active = this.activity(this.affected(workspaceId), found ? record.cwd : undefined);
    const running = createHash("sha256")
      .update(JSON.stringify([active.runningChats, active.runningTerminals]))
      .digest("hex")
      .slice(0, 16);
    const busy = active.runningChats.length + active.runningTerminals.length > 0;
    return {
      removesFolder: found !== null,
      keptReason,
      teardown,
      needsConfirmation:
        (!agent && !!teardown) || busy || keptReason !== undefined || (found !== null && holdsWork(found)),
      confirmation: `${found?.fingerprint ?? "keep"}.${running}${cleanupKey ? "." + cleanupKey : ""}`,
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

  private async cleanup(record: WorkspaceRecord, commands: string[], agent: boolean) {
    const tree = record.worktree!;
    const hash = commandHash(commands);
    if (agent) {
      if (!(await this.cleanupApprovals.has(tree.commonDir, hash))) return;
    } else {
      await this.cleanupApprovals.allow(tree.commonDir, hash);
    }
    const { env, shell } = await this.commandOptions(record);
    // If deletion is interrupted, even a restart must not replay the commands.
    const id = randomUUID();
    const mark = (message: string) =>
      this.deps.workspaces.setWorktree(record.id, {
        ...tree,
        teardownAttempt: { id, hash, message },
      });
    await mark("Cleanup was started. Check the folder before deleting it.");
    try {
      await runCleanup(record.cwd, commands, env, shell);
    } catch (error) {
      const message = error instanceof WorktreeError ? error.message : "Cleanup could not start";
      await mark(message);
      throw new WorktreeError(message);
    }
  }

  /** Whether git ignores something in the folder, such as installed packages. */
  async holdsIgnored(record: WorkspaceRecord): Promise<boolean> {
    return !!(await mustGit(record.cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]));
  }

  private inUse(record: WorkspaceRecord): boolean {
    return this.deciding.has(record.id) || this.deps.removing.hasToolIn(record.cwd) ||
      this.affected(record.id).length !== 1 || this.deps.workspaces.allWorkspaces().some(
        w => w.id !== record.id && isWithin(w.cwd, record.cwd));
  }

  /** Never run cleanup hooks or discard ignored files on a sidebar action. */
  async canRelease(record: WorkspaceRecord): Promise<boolean> {
    if (!record.worktree || this.inUse(record)) return false;
    try {
      return !(await this.holdsIgnored(record)) && holdsNothing(await this.removal(record.id));
    } catch {
      return false;
    }
  }

  async restoreCheckout(record: WorkspaceRecord): Promise<void> {
    if (!record.worktree || !record.restoreBranch) return;
    const cwd = await mainCheckout(record.worktree.commonDir);
    if (!cwd || await commonDirOf(cwd) !== record.worktree.commonDir) {
      throw new WorktreeError("The original repository is unavailable");
    }
    await createWorktree({
      cwd, root: this.root, ownerId: record.id, restorePath: record.cwd,
      branch: { kind: "existing", name: record.restoreBranch }, isolated: true,
    });
  }

  async checkProjectRemoval(record: WorkspaceRecord) {
    await this.requireNoTeamWork(record, !!record.worktree);
    if (this.deciding.has(record.id) || this.archiving.has(record.id) ||
        this.runningSetups().some(setup => setup.folder === record.cwd)) {
      throw new WorktreeRequestError(409, "This workspace is busy. Try again later.");
    }
  }

  /**
   * Takes a workspace out of the lists, and deletes its folder when Gomsoon made it. Work
   * that would be lost stops this unless `confirm` matches what was shown, or `force` is set.
   */
  async archive(
    workspaceId: string,
    { confirm, force, teardown, byAgent = false, idleOnly = false }: {
      idleOnly?: boolean;
      confirm?: string;
      force?: boolean;
      teardown?: TeardownDecision;
      byAgent?: boolean;
    } = {},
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
      release = this.deps.removing.hold(asked.cwd, Boolean(asked.worktree));
      const removal = await this.removal(workspaceId, byAgent);
      if (idleOnly && (!asked.worktree || removal.needsConfirmation || !holdsNothing(removal) ||
          (await this.holdsIgnored(asked).catch(() => true)) || this.inUse(asked) ||
          this.activity([asked], asked.cwd).chats.length)) {
        return { status: "blocked", removal };
      }
      const cleanup = removal.teardown;
      // An unreadable list cannot be approved. A prior attempt, however, needs a person.
      if (byAgent && cleanup?.error && asked.worktree?.teardownAttempt) {
        throw new WorktreeError(cleanup.error);
      }
      const goes = removal.removesFolder && !confirm?.startsWith("keep.");
      await this.requireNoTeamWork(asked, goes);
      const stale = confirm !== removal.confirmation;
      if (
        (cleanup && !byAgent && (!teardown || stale)) ||
        (teardown === "run" && (!cleanup || cleanup.error)) ||
        (stale && (confirm !== undefined || (!force && removal.needsConfirmation)))
      ) {
        return { status: "blocked", removal };
      }
      const record = this.workspace(workspaceId);
      const affected = this.affected(workspaceId);
      // Someone who agreed to keep the folder has not agreed to lose it.
      const remove = removal.removesFolder && !confirm?.startsWith("keep.");
      if (remove && this.deps.removing.hasToolIn(record.cwd)) {
        throw new WorktreeRequestError(409, "A plugin tool is still running in this folder. Wait for it to finish or turn off the plugin, then try again.");
      }
      if (remove && cleanup && !cleanup.error && (teardown === "run" || byAgent)) {
        const finished = this.claimSetup(record);
        if (!finished) {
          throw new WorktreeRequestError(409, "Cleanup commands cannot run in a shared project");
        }
        try {
          await this.cleanup(record, cleanup.commands, byAgent);
        } finally {
          finished();
        }
      }
      const gone = remove ? affected : [record];
      await this.stop(gone, remove ? record.cwd : undefined);
      // Looked at again: stopping and cleanup took time.
      await this.requireNoTeamWork(record, remove);
      for (const { id } of gone) this.naming.get(id)?.abort();
      if (remove) {
        try {
          if (idleOnly) {
            // Cleanup commands may have been added since the first look.
            if ((await planCleanup(record)) || this.activity(gone, record.cwd).chats.length || this.deps.removing.hasToolIn(record.cwd)) {
              return { status: "blocked", removal };
            }
            await this.deps.workspaces.rememberCheckout(record.id, removal.branch!);
          }
          await removeWorktree(ownedWorktree(record)!, {
            protectIgnored: idleOnly,
            confirmed: confirm?.split(".")[0],
            force,
            mayDiscard: (found) => !holdsWork(found) && (!idleOnly || found.branch === removal.branch),
          });
        } catch (error) {
          if (!(error instanceof NotConfirmedError)) throw error;
          return { status: "blocked", removal: await this.removal(workspaceId) };
        }
      }
      // Listed until its folder is gone, so that quitting half way does not hide what is left.
      const { chats, owners } = this.activity(gone, remove ? record.cwd : undefined);
      const members = new Map(gone.map(ws => [ws.id, [] as string[]]));
      for (const [chat, owner] of owners) (members.get(owner) ?? members.get(record.id)!).push(chat);
      for (const ws of gone) {
        await this.deps.workspaces.archiveWorkspace(ws.id, {
          sessionIds: members.get(ws.id)!,
          removed: remove,
          branch: ws.id === record.id ? removal.branch : null,
        });
      }
      // The folder is gone by now: one chat that cannot be archived must not stop the others.
      if (remove) {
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

  archivedWorkspaces() {
    return this.deps.workspaces.allWorkspaces().filter(w => w.archivedAt).map(w => ({
      id: w.id,
      name: w.worktree ? repositoryName(w.worktree.commonDir) + " / " + w.name : w.name,
      archivedAt: w.archivedAt,
      sessionIds: w.archiveGroup?.sessionIds ?? [],
    }));
  }

  async restore(id: string, folderOnly = false) {
    const record = this.deps.workspaces.getWorkspace(id);
    if (!record?.archivedAt || this.archiving.has(id) || this.deps.removing.has(record.cwd)) {
      throw new WorktreeRequestError(409, "This workspace is active or busy.");
    }
    const group = record.archiveGroup;
    this.archiving.add(id);
    const release = this.deps.removing.hold(record.cwd);
    try {
      await this.requireNoTeamWork(record, true);
      if (this.deps.refusesSetup?.({ folder: record.cwd, repository: record.worktree?.commonDir ?? record.cwd })) {
        throw new WorktreeError("Restore shared projects from the team.");
      }
      if (group?.removed && record.worktree) {
        if (!group.branch) throw new WorktreeError("No saved branch for this checkout.");
        const cwd = await mainCheckout(record.worktree.commonDir);
        if (!cwd || await commonDirOf(cwd) !== record.worktree.commonDir) {
          throw new WorktreeError("The original repository is unavailable.");
        }
        // An earlier attempt may have created the checkout but failed to save a chat.
        const present = await lstat(record.cwd).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err;
          return null;
        });
        if (present) {
          if (!present.isDirectory() || describeGit(record.cwd)?.branch !== group.branch) {
            throw new WorktreeError("Another folder occupies the original worktree path.");
          }
          await assertOwned(ownedWorktree(record)!);
        } else {
          await createWorktree({
            cwd, root: this.root, ownerId: id, restorePath: record.cwd,
            branch: { kind: "existing", name: group.branch }, isolated: true,
          });
        }
      } else if (record.worktree && !group && !describeGit(record.cwd)) {
        throw new WorktreeError("This older archive has no saved branch. Reopen the original checkout first.");
      } else if (await realpath(record.cwd) !== record.cwd ||
          (record.worktree && await commonDirOf(record.cwd) !== record.worktree.commonDir)) {
        throw new WorktreeError("The original folder is unavailable.");
      }
      if (record.worktree && !group?.removed) await assertOwned(ownedWorktree(record)!);
      if (!folderOnly && group?.removed) {
        for (const sessionId of group.sessionIds) await this.deps.restoreChat(sessionId);
      }
      await this.deps.workspaces.reopenWorkspace(id);
    } catch (err) {
      throw new WorktreeRequestError(409, err instanceof Error ? err.message : "Restore failed");
    } finally {
      release();
      this.archiving.delete(id);
    }
  }

  /** Team work that is going on or waits for a decision keeps its folder, whatever was confirmed. */
  private async requireNoTeamWork(record: WorkspaceRecord, folderGoes: boolean): Promise<void> {
    const gone = folderGoes && !record.archivedAt ? this.affected(record.id) : [record];
    if (await this.deps.team?.held(gone.map((w) => w.id), folderGoes ? record.cwd : undefined)) {
      throw new WorktreeRequestError(
        409,
        "Shared work here is not finished. Wait for its runs to end and apply or discard held changes first.",
      );
    }
  }

  private async stop(workspaces: WorkspaceRecord[], folder?: string): Promise<void> {
    const { chats, runningTerminals } = this.activity(workspaces, folder);
    // Only for those still waiting: stopping also drops what is kept for a chat that is not.
    const waiting = chats.filter((id) => this.deps.isAwaiting(id));
    await Promise.all(waiting.map((id) => this.deps.stopWaiting(id)));
    // Also the idle ones: a message may still be reading its files.
    const stops = await Promise.allSettled(chats.map((id) => this.deps.chat.stopForArchive(id)));
    const failure = stops.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
    for (const id of runningTerminals) this.deps.terminals.kill(id);
    if (runningTerminals.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, TERMINAL_EXIT_MS));
    }
  }
}

function holdsNothing(check: WorkspaceRemoval): boolean {
  return check.removesFolder && !!check.branch && !check.teardown && !check.keptReason &&
    !check.changed.length && !check.untracked.length && !check.operation &&
    !check.submodules.length && !check.repositories.length && !check.commits.count;
}

function ownedWorktree({ id, cwd, worktree }: WorkspaceRecord): OwnedWorktree | null {
  if (!worktree) return null;
  const { commonDir, base, baseCommit } = worktree;
  return { path: cwd, commonDir, ownerId: id, base, baseCommit };
}
