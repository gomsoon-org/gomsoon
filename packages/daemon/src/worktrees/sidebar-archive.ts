import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { assertOwned } from "./remove.js";
import { z } from "zod";
import type { WorkspaceRecord } from "@gomsoon/protocol";
import type { AgentToolsService } from "../agent-tools/service.js";
import type { ChatRuntimeManager } from "../chat/chat-runtime.js";
import type { SessionImportService } from "../sessions/session-importer.js";
import type { PtyTerminalManager } from "../terminal/pty-manager.js";
import { OverlapQueue } from "./overlap-queue.js";
import { isWithin, type RemovingFolders } from "./removing.js";
import { WorktreeRequestError, type WorktreeService } from "./service.js";

const project = z.object({ workspaceIds: z.array(z.string().min(1)).min(1), token: z.string().optional() });
const chat = z.object({ sessionId: z.string().min(1), stop: z.boolean().optional() });
const ok = { ok: true };
const changed = "Project activity changed. Review the project again before removing it.";

type TreePlan = {
  root: string;
  /** Parents come before their children. */
  levels: string[][];
  ids: string[];
  running: Map<string, string | null>;
};

export class SidebarArchive {
  private previews = new Map<string, TreePlan>();
  private timers = new Map<string, NodeJS.Timeout>();
  private undos = new Map<string, Map<string, string>>();
  private readonly chatTurns = new OverlapQueue((a, b) => a === b);
  private readonly folderTurns = new OverlapQueue((a, b) => isWithin(a, b) || isWithin(b, a));
  private cleanups = Promise.resolve();
  private closed = false;

  constructor(
    private folders: SessionImportService,
    private runtime: ChatRuntimeManager,
    private agents: AgentToolsService,
    private trees: WorktreeService,
    private terminals: PtyTerminalManager,
    private removing: RemovingFolders,
    private refuseShared: (id: string) => void,
  ) {}

  resume() {
    for (const folder of this.folders.allWorkspaces()) {
      if (folder.releaseAfter && !folder.archivedAt) this.schedule(folder.id, folder.releaseAfter);
    }
    void this.pruneMissingWorktrees();
  }

  /**
   * Auto-archives managed worktrees whose folder was removed outside Gomsoon once they hold no
   * active chats or running terminals. Serialized with delayed releases to avoid racing Undo.
   */
  pruneMissingWorktrees(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const candidates = this.folders
      .allWorkspaces()
      .filter((w) => !w.archivedAt && Boolean(w.worktree?.commonDir) && !w.releaseAfter);
    if (candidates.length === 0) return Promise.resolve();
    const run = this.cleanups.then(async () => {
      for (const candidate of candidates) {
        if (this.closed) return;
        await this.folderTurns.run([candidate.cwd], async () => {
          if (this.closed) return;
          const current = this.folders.getWorkspace(candidate.id);
          if (!current || current.archivedAt || !current.worktree?.commonDir || current.releaseAfter) return;
          if (this.removing.has(current.cwd)) return;
          const missing = await lstat(current.cwd).then(
            () => false,
            (error: NodeJS.ErrnoException) => error.code === "ENOENT",
          );
          if (!missing) return;
          const live = this.runtime.listSessionSummaries();
          if (live.some((s) => s.workspaceId === current.id || s.projectId === current.id || isWithin(s.cwd, current.cwd))) {
            return;
          }
          const imported = this.folders.listImportedSessions();
          if (imported.some((s) => s.workspaceId === current.id || isWithin(s.cwd, current.cwd))) {
            return;
          }
          if (this.terminals.list().some((t) => t.workspaceId === current.id && t.status === "running")) {
            return;
          }
          try {
            await this.trees.checkProjectRemoval(current);
          } catch {
            return;
          }
          await this.folders.archiveWorkspace(current.id);
        });
      }
    }).catch((error) => {
      console.warn("Could not prune missing worktrees", error);
    });
    this.cleanups = run;
    return run;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await this.cleanups.catch(() => undefined);
  }

  private chat(id: string) {
    return this.runtime.peekSession(id) ??
      this.folders.listImportedSessions({ includeArchived: true }).find(s => s.id === id);
  }

  private foldersOf(ids: string[]) {
    return ids.flatMap(id => {
      const chat = this.chat(id);
      return chat ? [chat.cwd, this.folders.getWorkspace(chat.workspaceId)?.cwd] : [];
    }).filter((cwd): cwd is string => !!cwd);
  }

  /**
   * An Undo and a cleanup must never race to re-open and remove the same checkout. The chats are
   * held first, so that actions on one chat keep their order even if it moves to another folder.
   */
  private exclusive<T>(ids: string[], work: () => Promise<T>, folders: string[] = []): Promise<T> {
    return this.chatTurns.run(ids, async () => {
      for (;;) {
        const held = [...folders, ...this.foldersOf(ids)];
        const done = await this.folderTurns.run(held, async () =>
          // A chat can move while this waits.
          this.foldersOf(ids).every(cwd => held.includes(cwd)) ? { value: await work() } : null);
        if (done) return done.value;
      }
    });
  }

  private onProject<T>(workspaceIds: string[], work: () => Promise<T>) {
    const selected = new Set(workspaceIds);
    const chats = [
      ...this.runtime.listSessionSummaries()
        .filter(s => selected.has(s.workspaceId) || (s.projectId && selected.has(s.projectId))).map(s => s.sessionId),
      ...this.folders.listImportedSessions().filter(s => selected.has(s.workspaceId)).map(s => s.id),
    ];
    const folders = this.folders.listWorkspaces().filter(w => selected.has(w.id)).map(w => w.cwd);
    return this.exclusive([...new Set(chats)], work, folders);
  }

  async handle(path: string, body: unknown) {
    try {
      return { status: 200, body: await this.act(path, body) };
    } catch (error) {
      const status = error instanceof z.ZodError ? 400 :
        error instanceof WorktreeRequestError ? error.statusCode : 409;
      return { status, body: { error: "archive_failed", message: error instanceof Error ? error.message : "Archive failed" } };
    }
  }

  private async act(path: string, body: unknown) {
    if (path === "/api/archive/tree-preview") {
      const { sessionId } = chat.parse(body);
      // An Undo that is still under way brings the children back after their parent.
      const plan = await this.chatTurns.run([sessionId], async () => this.treePlan(sessionId));
      if (!plan) return { tree: null };
      const token = randomUUID();
      this.previews.set(token, plan);
      setTimeout(() => this.previews.delete(token), 300_000).unref();
      return { tree: { chats: plan.ids.length, running: plan.running.size, token } };
    }
    if (path === "/api/archive/tree") {
      const { sessionId, token } = chat.extend({ token: z.string() }).parse(body);
      return this.exclusive(this.previews.get(token)?.ids ?? [sessionId], () => this.archiveTree(sessionId, token));
    }
    if (path === "/api/archive/tree-undo") {
      const { token } = z.object({ token: z.string() }).parse(body);
      const entries = this.undos.get(token);
      if (!entries) throw new WorktreeRequestError(409, "Undo expired. Restore chats from Archived.");
      await this.exclusive([...entries.keys()], () => this.restoreTree(entries));
      return ok;
    }
    if (path === "/api/archive/chat" || path === "/api/archive/restore") {
      const { sessionId, stop } = chat.parse(body);
      await this.exclusive([sessionId], () =>
        path.endsWith("/restore") ? this.restore(sessionId) : this.archive(sessionId, !!stop, true));
      return ok;
    }
    const { workspaceIds, token } = project.parse(body);
    if (path === "/api/archive/preview") {
      // Waits for what is under way, but does not hold up others while it only looks.
      await this.onProject(workspaceIds, async () => {});
      return (await this.plan(workspaceIds)).summary;
    }
    if (path !== "/api/archive/remove" || !token) throw new WorktreeRequestError(400, "Invalid request");
    await this.onProject(workspaceIds, () => this.remove(workspaceIds, token));
    return ok;
  }

  private busy(id: string) {
    return this.runtime.isBusy(id) || this.agents.isAwaiting(id);
  }

  /** The active chats under `root`, level by level. */
  private activeTree(root: string, sessions: ReturnType<ChatRuntimeManager["listSidebarSummaries"]>) {
    // Follow parent links even through archived chats, without reopening them.
    const children = new Map<string, string[]>();
    for (const { sessionId, parentSessionId } of sessions) {
      if (!parentSessionId) continue;
      const group = children.get(parentSessionId) ?? [];
      group.push(sessionId);
      children.set(parentSessionId, group);
    }
    const levels: string[][] = [];
    const seen = new Set<string>();
    for (let level = [root]; level.length;) {
      for (const id of level) seen.add(id);
      levels.push(level.filter(id => !this.runtime.isArchived(id)));
      level = level.flatMap(id => children.get(id) ?? []).filter(id => !seen.has(id));
    }
    return levels;
  }

  private treePlan(root: string): TreePlan | null {
    const sessions = this.runtime.listSidebarSummaries();
    const parent = sessions.find(s => s.sessionId === root);
    if (!parent || parent.parentSessionId || parent.archivedAt) return null;
    const levels = this.activeTree(root, sessions);
    const ids = levels.flat();
    if (ids.length < 2) return null;
    for (const id of ids) this.refuseShared(id);
    const running = new Map<string, string | null>();
    for (const id of ids) {
      if (this.busy(id)) running.set(id, this.runtime.archiveTurnId(id));
    }
    return { root, levels, ids, running };
  }

  private approvedActivity(plan: TreePlan, id: string, turn: string | null) {
    // An agent can finish its own turn but still be waiting for a child.
    return plan.running.has(id) && (plan.running.get(id) === turn ||
      (turn === null && !this.runtime.isBusy(id) && this.agents.isAwaiting(id)));
  }

  private async archiveTree(root: string, token: string) {
    const approved = this.previews.get(token);
    this.previews.delete(token);
    const plan = this.treePlan(root);
    const members = new Set(approved?.ids);
    if (!approved || approved.root !== root || !plan || plan.ids.length !== members.size ||
        plan.ids.some(id => !members.has(id)) ||
        [...plan.running].some(([id, turn]) => !this.approvedActivity(approved, id, turn))) {
      throw new WorktreeRequestError(409, "The chats changed. Review them again before archiving.");
    }
    const archived = new Map<string, string>();
    const folders = new Map<string, string>();
    let stopped = false;
    const stop = async (id: string) => {
      if (this.runtime.isArchived(id)) return;
      const current = this.runtime.peekSession(id);
      const turn = this.runtime.archiveTurnId(id);
      if (!current || (this.busy(id) && !this.approvedActivity(plan, id, turn))) {
        throw new WorktreeRequestError(409, "The running tasks changed. Review the chats again.");
      }
      this.refuseShared(id);
      if (this.busy(id)) stopped = true;
      if (this.agents.isAwaiting(id)) await this.agents.stopWaiting(id);
      // Only record our own archive after the last asynchronous consent check.
      this.refuseShared(id);
      this.runtime.checkArchiveTurn(id, turn);
      try {
        await this.agents.archiveChat(id);
        folders.set(current.workspaceId, id);
      } finally {
        const at = this.runtime.peekSession(id)?.archivedAt;
        if (at) archived.set(id, at);
      }
    };
    try {
      // Stop parents before their children can notify them of completion.
      for (const level of plan.levels) {
        // All of a level ends before a failure rolls it back.
        const failed = (await Promise.allSettled(level.map(stop))).find(r => r.status === "rejected");
        if (failed) throw failed.reason;
      }
      for (const [folder, id] of folders) await this.delayRelease(folder, id);
      if (this.activeTree(root, this.runtime.listSidebarSummaries()).flat().length) {
        throw new WorktreeRequestError(409, "The chats changed. Review them again before archiving.");
      }
    } catch (error) {
      let reason = error instanceof Error ? error.message : "Archive failed.";
      try {
        await this.restoreTree(archived);
      } catch (restoreError) {
        reason += " " + (restoreError instanceof Error ? restoreError.message : "Restore failed.");
      }
      if (stopped) reason += " Stopped tasks were not restarted.";
      throw new WorktreeRequestError(409, reason);
    }
    const undo = randomUUID();
    this.undos.set(undo, archived);
    setTimeout(() => this.undos.delete(undo), 60_000).unref();
    return { undo };
  }

  private async restoreTree(entries: Map<string, string>) {
    const failures: string[] = [];
    for (const [id, at] of entries) {
      if (this.runtime.peekSession(id)?.archivedAt !== at) continue;
      try {
        await this.restore(id);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : "Restore failed.");
      }
    }
    if (failures.length) throw new WorktreeRequestError(409,
      `Could not restore ${failures.length} chat(s). ${failures[0]} Retry from Archived.`);
  }

  private async archive(id: string, stop: boolean, delay: boolean) {
    const live = this.runtime.peekSession(id);
    const imported = this.folders.listImportedSessions({ includeArchived: true }).find(s => s.id === id);
    const session = live ?? imported;
    if (!session) throw new WorktreeRequestError(404, "Chat not found");
    if (this.runtime.isArchived(id)) return;
    this.refuseShared(id);
    if (!stop && this.busy(id)) throw new WorktreeRequestError(409, "This task is running");
    if (this.agents.isAwaiting(id)) await this.agents.stopWaiting(id);
    if (live) await this.agents.archiveChat(id);
    else await this.agents.setImportedArchived(id, true);
    if (delay) {
      try {
        await this.delayRelease(session.workspaceId, id);
      } catch (error) {
        try {
          // No release was installed. Leave any earlier timer and checkout alone.
          if (imported) await this.agents.setImportedArchived(id, false);
          else await this.runtime.unarchiveSession(id);
        } catch (restoreError) {
          throw new WorktreeRequestError(409,
            `${String(error)} Could not restore the chat: ${String(restoreError)}. Retry from Archived.`);
        }
        throw error;
      }
    }
  }

  private async delayRelease(workspaceId: string, id: string) {
    const folder = this.folders.getWorkspace(workspaceId);
    if (!folder?.worktree || folder.archivedAt) return;
    const pending = { chatId: id, at: Date.now() + 10_000 };
    await this.folders.scheduleRelease(folder.id, pending);
    this.schedule(folder.id, pending);
  }

  private schedule(folderId: string, pending: NonNullable<WorkspaceRecord["releaseAfter"]>) {
    clearTimeout(this.timers.get(folderId));
    const timer = setTimeout(() => {
      this.timers.delete(folderId);
      // One at a time, as each reads the whole folder.
      this.cleanups = this.cleanups.then(() => this.cleanUp(folderId, pending))
        .catch(error => console.warn("Kept checkout after archiving chat", error));
    }, Math.max(0, pending.at - Date.now()));
    this.timers.set(folderId, timer.unref());
  }

  private async cleanUp(folderId: string, pending: NonNullable<WorkspaceRecord["releaseAfter"]>) {
    const place = this.folders.getWorkspace(folderId)?.cwd;
    if (!place) return;
    await this.folderTurns.run([place], async () => {
      const folder = this.folders.getWorkspace(folderId);
      if (!folder || folder.archivedAt || folder.releaseAfter?.at !== pending.at) return;
      // Installed packages keep most folders. That is quick to see, unlike the full examination.
      if (this.runtime.isArchived(pending.chatId) && !(await this.trees.holdsIgnored(folder).catch(() => false))) {
        this.refuseShared(pending.chatId);
        const result = await this.trees.archive(folderId, { idleOnly: true });
        if (result.status === "archived") return;
      }
      await this.folders.scheduleRelease(folderId, undefined);
    });
  }

  private async restore(id: string) {
    const live = this.runtime.peekSession(id);
    const imported = this.folders.listImportedSessions({ includeArchived: true }).find(s => s.id === id);
    const session = live ?? imported;
    if (!session) throw new WorktreeRequestError(404, "Chat not found");
    if (!this.runtime.isArchived(id)) return;
    this.refuseShared(id);
    const folder = this.folders.getWorkspace(session.workspaceId);
    if (folder) {
      clearTimeout(this.timers.get(folder.id));
      this.timers.delete(folder.id);
      if (folder.releaseAfter) await this.folders.scheduleRelease(folder.id, undefined);
      if (folder.restoreBranch && folder.worktree) {
        const present = await lstat(folder.cwd).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (!present) await this.trees.restoreCheckout(folder);
        else await assertOwned({ ...folder.worktree, ownerId: folder.id, path: folder.cwd });
      }
      if (folder.archivedAt) {
        const opened = await this.folders.createWorkspace({ cwd: folder.cwd });
        if (opened.workspace.id !== folder.id) throw new Error("The original folder is in use");
      }
      if (folder.restoreBranch) await this.folders.rememberCheckout(folder.id, undefined);
    }
    if (imported) await this.agents.setImportedArchived(id, false);
    else await this.runtime.unarchiveSession(id);
  }

  private members(ids: string[]) {
    const all = this.folders.listWorkspaces();
    const first = all.find(w => w.id === ids[0]);
    if (!first) throw new WorktreeRequestError(409, changed);
    const repoId = (w: WorkspaceRecord) => w.git?.repositoryId ?? w.worktree?.commonDir;
    const firstRepo = repoId(first);
    const members = firstRepo ? all.filter(w => repoId(w) === firstRepo) : [first];
    if (members.length !== new Set(ids).size || ids.some(id => !members.some(w => w.id === id))) throw new WorktreeRequestError(409, changed);
    return members;
  }

  private async plan(ids: string[]) {
    const members = this.members(ids);
    const selected = new Set(members.map(w => w.id));
    const sessions = this.runtime.listSessionSummaries();
    // Moved imports keep their original location in the discovery index.
    const loaded = new Set(sessions.map(s => s.sessionId));
    const imports = this.folders.listImportedSessions().filter(s => !loaded.has(s.id));
    const chats = [...new Set([
      ...sessions.filter(s => selected.has(s.projectId === undefined ? s.workspaceId : s.projectId ?? "")).map(s => s.sessionId),
      ...imports.filter(s => selected.has(s.workspaceId)).map(s => s.id),
    ])].sort();
    const running = chats.filter(id => this.busy(id));
    const terminals = this.terminals.list().filter(t => selected.has(t.workspaceId) && t.status === "running").map(t => t.id).sort();
    const release: string[] = [];
    for (const w of members) {
      await this.trees.checkProjectRemoval(w);
      if (w.worktree && !sessions.some(s => !chats.includes(s.sessionId) && isWithin(s.cwd, w.cwd)) &&
          await this.trees.canRelease(w)) release.push(w.id);
    }
    for (const id of chats) this.refuseShared(id);
    const token = createHash("sha256").update(JSON.stringify([
      members.map(w => [w.id, w.cwd, w.git?.branch]), chats, running.map(id => [id, this.runtime.peekSession(id)?.activeTurnId]), terminals, release,
    ])).digest("hex");
    const keep = members.filter(w => w.worktree).length - release.length;
    return { members, chats, terminals, release, summary: {
      chats: chats.length, running: running.length, remove: release.length, keep, token,
    } };
  }

  private async remove(ids: string[], token: string) {
    const members = this.members(ids);
    const unlock = members.map(w => this.removing.hold(w.cwd, !!w.worktree));
    try {
      const plan = await this.plan(ids);
      if (plan.summary.token !== token) throw new WorktreeRequestError(409, changed);
      for (const id of plan.chats) await this.archive(id, true, false);
      const exited = plan.terminals.map(id => this.terminals.exited(id));
      for (const id of plan.terminals) this.terminals.kill(id);
      await Promise.all(exited);
      for (const w of members) await this.hide(w, plan.release.includes(w.id));
    } finally {
      for (const release of unlock) release();
    }
  }

  private async hide(w: WorkspaceRecord, release: boolean) {
    clearTimeout(this.timers.get(w.id));
    this.timers.delete(w.id);
    if (release) {
      try {
        const result = await this.trees.archive(w.id, { idleOnly: true });
        if (result.status === "archived") return;
      } catch (error) {
        // A failed git cleanup must not strand the remaining project entries.
        await this.trees.checkProjectRemoval(w);
        console.warn("Kept checkout during project removal", error);
      }
    }
    await this.folders.archiveWorkspace(w.id);
  }
}
