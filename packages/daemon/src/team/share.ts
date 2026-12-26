/**
 * Turning a project into a shared one, on the host alone, and the gate that
 * keeps the host's personal work out of it from then on.
 *
 * Which folders are shared is written down before a share exists, so that no
 * moment leaves a shared folder open. Only an entry that was never confirmed,
 * and has no record, is dropped. When the list cannot be read, every folder is
 * closed.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import {
  ChatAttachmentSchema, MAX_ATTACHMENT_BYTES, TeamIdSchema,
  type ChatAttachment, type ChatSessionState, type TeamEvent, type TeamResponse, type WorkspaceRecord,
} from "@gomsoon/protocol";
import { AttachmentError, AttachmentStore, safeFileName } from "../attachments/store.js";
import { describeGit } from "../worktrees/describe.js";
import { configureTeamFiles, guarded } from "./files.js";
import {
  attachmentRef, configureTeamHistory, follow, startingHistory, type HistoryChat, type HistoryTree,
} from "./history.js";
import { insideGit, surveyFolder } from "./ignore.js";
import { committed, openTeam, recordedShares, TeamError, transact } from "./journal.js";
import { closeTeam, createShare, finishCleanup } from "./roster.js";

/** What the owner is shown before agreeing. `preview` names exactly this. */
export type SharePreview = Extract<TeamResponse, { type: "preview" }>["body"];

/** What no one who may only read the folder names can be left to guess. */
const NOTICES: SharePreview["notices"] = ["history", "command_output", "linux_only", "future_worktrees"];
const FILE_LIMIT = 10_000;

export interface SharingHost {
  /** An absolute path that stays the same for as long as the daemon runs. */
  homeDir: string;
  workspaces: {
    /** Archived ones too. */
    allWorkspaces(): WorkspaceRecord[];
    /** Ends once no change to the list is under way. */
    settled(): Promise<void>;
  };
  chats: {
    /** Every chat the host has, archived and not yet opened ones too. */
    list(): { id: string; cwd: string; archived: boolean }[];
    /** A chat as recorded, without opening it. */
    read(id: string): Promise<{ state: ChatSessionState; truncated: boolean } | null>;
    isBusy(id: string): boolean;
    isArchived(id: string): boolean;
    waitForIdle(id: string): Promise<void>;
  };
  /** The folders of the automations that would still run. */
  automations(): Promise<string[]>;
  /** The setup commands of new worktrees that have not ended. */
  setups(): { folder: string; repository: string; ended: Promise<void> }[];
}

/** One shared project, as the host keeps it. Never leaves the host. */
interface Scope {
  share: string;
  /** The workspace that was shared. */
  project: string;
  /** The project's folder. */
  root: string;
  /** git's shared folder, and where the project is inside each checkout of it. */
  repository: string | null;
  rel: string;
  trees: { tree: string; folder: string; spelled: string }[];
  /** Written before the share's record was, and not yet seen to have one. */
  unconfirmed?: boolean;
}

interface Tree {
  tree: string;
  name: string;
  folder: string;
  spelled: string;
  removed: boolean;
}

const real = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
};

const identity = (path: string): string | undefined => {
  try {
    const found = statSync(path, { bigint: true });
    return `${found.dev}:${found.ino}`;
  } catch {
    return undefined;
  }
};

const same = (a: string, b: string): boolean => a === b || (identity(a) !== undefined && identity(a) === identity(b));

/** A folder and everything above it. */
function upFrom(folder: string): string[] {
  const found = [real(folder)];
  while (dirname(found.at(-1)!) !== found.at(-1)) found.push(dirname(found.at(-1)!));
  return found;
}

/** Whether `folder` is `root` or inside it, however either is spelled. */
const inside = (root: string, folder: string): boolean => upFrom(folder).some((at) => same(at, root));

/** Every git checkout that holds a folder, the innermost first. */
function checkoutsOf(folder: string): { top: string; commonDir: string }[] {
  return upFrom(folder).flatMap((top) => {
    const git = existsSync(join(top, ".git")) ? describeGit(top) : undefined;
    return git ? [{ top, commonDir: real(git.repositoryId) }] : [];
  });
}

function matches(scope: Scope, folder: string): boolean {
  if (inside(scope.root, folder) || scope.trees.some((tree) => inside(tree.folder, folder))) return true;
  const { repository, rel } = scope;
  return (
    repository !== null &&
    checkoutsOf(folder).some(({ top, commonDir }) => same(commonDir, repository) && (!rel || inside(join(top, rel), folder)))
  );
}

/**
 * Whether setup commands there could write into a scope. They are handed their repository's main
 * checkout, so those of any worktree of the project's repository can.
 */
function reaches(scope: Scope, { folder, repository }: { folder: string; repository: string }): boolean {
  if (scope.repository !== null && same(scope.repository, repository)) return true;
  return matches(scope, folder) || matches(scope, repository);
}

/** Written to disk before it is trusted: losing it would reopen a shared folder. */
async function save(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(value));
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
  const folder = await open(dirname(path), "r");
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function createSharing(host: SharingHost) {
  const home = resolve(host.homeDir);
  const scopesFile = join(home, "team-shares.json");
  const historyFile = (share: string) => join(home, "team-history", `${share}.json`);
  const copies = join(home, "team-files");
  const uploads = new AttachmentStore(home);

  let scopes: Scope[] = [];
  /** The list is there and cannot be read, so nothing can be told to be private. */
  let lost = false;
  let pending: Scope | undefined;
  let transition: Promise<unknown> | undefined;
  let teamOpen = false;
  let closing = false;
  let giveUp = () => {};
  const abandoned = new Promise<void>((resolve) => (giveUp = resolve));
  const reading = new Map<string, Promise<TeamEvent[]>>();

  const ended = (scope: Scope) => committed(scope.share)?.ended === true;
  const active = () => scopes.filter((scope) => !ended(scope));

  /** Whether a folder is shared. What is shared is never run with the host's own access. */
  const shared = (folder: string): boolean => lost || active().some((scope) => matches(scope, folder));
  /** The same, or about to be: no new personal work may begin there. */
  const blocks = (folder: string): boolean => shared(folder) || (pending !== undefined && matches(pending, folder));
  /** The same for setup commands, which can write outside the folder they run in. */
  const blocksSetup = (place: { folder: string; repository: string }): boolean =>
    lost || [...active(), ...(pending ? [pending] : [])].some((scope) => reaches(scope, place));

  function openJournal(): void {
    if (teamOpen) return;
    try {
      openTeam(home);
    } catch (error) {
      throw new TeamError("unavailable", { cause: error });
    }
    teamOpen = true;
    // Only the daemon that holds the team folder answers for what is in it.
    configureTeamFiles({ treeRoot, storage: copies });
    configureTeamHistory({ read: readInTurn, file: referredFile });
  }

  /**
   * A chat's uploaded file, while it is still the plain file the host stored. An
   * agent can write beside it, and a link would hand out another of the host's files.
   */
  async function storedFile(chat: string, id: string): Promise<(ChatAttachment & { path: string }) | undefined> {
    try {
      const found = ChatAttachmentSchema.safeParse((await uploads.status(chat, id)).attachment);
      if (!found.success) return undefined;
      const { name, size } = found.data;
      if (safeFileName(name) !== name || size > MAX_ATTACHMENT_BYTES) return undefined;
      const path = join(uploads.sessionDir(chat), id, name);
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1 || info.size !== size) return undefined;
      if ((await realpath(path)) !== join(await realpath(home), "attachments", chat, id, name)) return undefined;
      return { ...found.data, path };
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (missing || error instanceof AttachmentError || error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  async function referredFile(chat: string, attachment: string) {
    const id = (await uploads.ids(chat)).find((found) => attachmentRef(chat, found) === attachment);
    return id === undefined ? undefined : storedFile(chat, id);
  }

  async function read(share: string): Promise<TeamEvent[]> {
    const scope = scopes.find((found) => found.share === share);
    if (!scope) throw new TeamError("not_found");
    const saved = JSON.parse(await readFile(historyFile(share), "utf8")) as TeamEvent[];
    // What changed on the host since: folders that are gone and chats put away or brought back.
    const trees = new Map<string, Extract<TeamEvent, { type: "state" }>["body"] & { of: "tree" }>();
    const chats = new Map<string, Extract<TeamEvent, { type: "chat" }>["body"] & { of: "chat" }>();
    for (const event of saved) {
      if (event.type === "state" && event.body.of === "tree") trees.set(event.body.tree, event.body);
      if (event.type === "chat" && event.body.of === "chat") chats.set(event.body.chat, event.body);
    }
    const changes: Parameters<typeof follow>[2] = [];
    for (const tree of trees.values()) {
      const folder = scope.trees.find((found) => found.tree === tree.tree)?.folder;
      const gone = !!folder && !(await lstat(folder).catch(() => null));
      if (gone && tree.state === "active") changes.push({ type: "state", body: { ...tree, state: "removed" } });
    }
    for (const chat of chats.values()) {
      const archived = host.chats.isArchived(chat.chat);
      if (archived !== chat.archived) changes.push({ type: "chat", body: { ...chat, archived } });
    }
    if (!changes.length) return saved;
    const events = follow(share, saved, changes);
    await save(historyFile(share), events);
    return events;
  }

  /** One read at a time for a share, so that no two add the same change. */
  function readInTurn(share: string): Promise<TeamEvent[]> {
    const next = (reading.get(share) ?? Promise.resolve([])).catch(() => []).then(() => guarded(() => read(share)));
    reading.set(share, next);
    return next;
  }

  /** Whether a folder is the project's place in one of its repository's checkouts. */
  function isWorktreeOf(folder: string, { repository, rel }: Pick<Scope, "repository" | "rel">): boolean {
    const checkout = repository === null ? undefined : checkoutsOf(folder)[0];
    return !!checkout && same(checkout.commonDir, repository!) && same(folder, join(checkout.top, rel));
  }

  async function treeRoot(project: string, tree: string): Promise<string | undefined> {
    const scope = active().find((found) => found.project === project);
    const workspace = host.workspaces.allWorkspaces().find((found) => found.id === tree && !found.archivedAt);
    if (!scope || !workspace) return undefined;
    const folder = real(workspace.cwd);
    // A worktree made after sharing is part of the project; no other folder is.
    const listed = scope.trees.some((found) => found.tree === tree && same(found.folder, folder));
    return listed || isWorktreeOf(folder, scope) ? folder : undefined;
  }

  /** What sharing `project` would take in, looked up fresh from the host's own records. */
  async function inspect(project: string) {
    const workspaces = host.workspaces.allWorkspaces();
    const anchor = TeamIdSchema.safeParse(project).success
      ? workspaces.find((found) => found.id === project && !found.archivedAt)
      : undefined;
    if (!anchor || !identity(anchor.cwd)) throw new TeamError("not_found");
    const root = real(anchor.cwd);
    if (await insideGit(root)) throw new TeamError("unsupported");
    // The host's own records, keys and sign-ins are never part of a project.
    if (inside(root, home) || (inside(home, root) && !inside(join(home, "worktrees"), root))) {
      throw new TeamError("not_allowed");
    }
    /** Whether the folder about to be shared holds one that already is. */
    const holdsShared = (scope: Scope) =>
      [scope.root, ...scope.trees.map((tree) => tree.folder)].some((folder) => inside(root, folder));
    if (lost || active().some((scope) => matches(scope, root) || holdsShared(scope))) {
      throw new TeamError("not_allowed");
    }

    const checkout = checkoutsOf(root)[0];
    const repository = checkout?.commonDir ?? null;
    const rel = checkout ? relative(checkout.top, root) : "";

    const trees: Tree[] = [];
    let unplaced = 0;
    const chats = host.chats.list();
    // The shared workspace first, then those in use, so that one folder is one tree.
    const ordered = [anchor, ...workspaces.filter((w) => !w.archivedAt), ...workspaces.filter((w) => w.archivedAt)];
    for (const workspace of new Set(ordered)) {
      const present = identity(workspace.cwd) !== undefined;
      const folder = real(workspace.cwd);
      if (trees.some((tree) => same(tree.folder, folder))) continue;
      const worktree = present && isWorktreeOf(folder, { repository, rel });
      const removed =
        !present && !!repository && !!workspace.worktree && same(real(workspace.worktree.commonDir), repository);
      if (workspace === anchor || worktree || removed) {
        trees.push({ tree: workspace.id, name: workspace.name, folder, spelled: workspace.cwd, removed });
      } else if (!present && repository && !workspace.worktree && chats.some((chat) => chat.cwd === workspace.cwd)) {
        // Nothing says any more whether this folder belonged to the project.
        unplaced += 1;
      }
    }

    const scope: Scope = {
      share: "", project, root, repository, rel,
      trees: trees.map(({ tree, folder, spelled }) => ({ tree, folder, spelled })),
    };
    /** The deepest tree that holds a folder. */
    const treeOf = (folder: string) => {
      for (const at of upFrom(folder)) {
        const tree = trees.find((found) => same(found.folder, at));
        if (tree) return tree;
      }
      return undefined;
    };
    const taken: { id: string; tree: string; archived: boolean }[] = [];
    for (const chat of chats) {
      const tree = treeOf(chat.cwd);
      if (tree) taken.push({ id: chat.id, tree: tree.tree, archived: chat.archived });
      else if (matches(scope, chat.cwd)) unplaced += 1;
    }
    taken.sort((a, b) => (a.id < b.id ? -1 : 1));

    const surveys = [];
    for (const tree of trees) {
      if (!tree.removed) surveys.push({ tree: tree.tree, ...(await surveyFolder(project, tree.tree, tree.folder, copies)) });
    }
    const files = surveys.flatMap(({ tree, files }) => files.map((file) => ({ tree, ...file })));
    const automations = (await host.automations()).filter((folder) => matches(scope, folder)).length;

    const preview: SharePreview = {
      // Everything shown that sharing would take in: the folders, their files and the chats.
      preview: `p-${digest({
        project, surveys, taken, unplaced, trees: trees.map((tree) => [tree.tree, tree.removed]),
      }).slice(0, 48)}`,
      policy: 0,
      trees: trees.map(({ tree, name }) => ({
        tree,
        name: name.replace(/\p{Cc}+/gu, " ").trim().slice(0, 200) || "Folder",
        chats: taken.filter((chat) => chat.tree === tree).length,
        archived: taken.filter((chat) => chat.tree === tree && chat.archived).length,
      })),
      files: files.slice(0, FILE_LIMIT),
      omitted: surveys.reduce((sum, found) => sum + found.omitted, Math.max(0, files.length - FILE_LIMIT)),
      unplaced,
      runs: taken.filter((chat) => host.chats.isBusy(chat.id)).length +
        host.setups().filter((setup) => reaches(scope, setup)).length,
      automations,
      notices: NOTICES,
    };
    return { anchor, scope, trees, chats: taken, surveys, preview };
  }

  async function change(project: string, consentRevision: string): Promise<string> {
    const stopped = () => {
      if (closing) throw new TeamError("interrupted");
    };
    const first = await inspect(project);
    if (first.preview.preview !== consentRevision) throw new TeamError("stale");
    // An automation that would run in the shared project has to be paused by the owner first.
    if (first.preview.automations) throw new TeamError("unsupported");
    openJournal();

    pending = first.scope;
    try {
      await host.workspaces.settled();
      // Nothing new starts there now, so what still runs can only end.
      for (;;) {
        stopped();
        const busy = host.chats.list().filter((chat) => matches(first.scope, chat.cwd) && host.chats.isBusy(chat.id));
        const running = [
          ...busy.map((chat) => host.chats.waitForIdle(chat.id)),
          ...host.setups().filter((setup) => reaches(first.scope, setup)).map((setup) => setup.ended),
        ];
        if (!running.length) break;
        // A command may never end, and closing the daemon does not wait for it.
        await Promise.race([Promise.all(running), abandoned]);
      }
      const found = await inspect(project);
      stopped();
      if (found.preview.preview !== consentRevision) throw new TeamError("stale");
      if (found.preview.automations) throw new TeamError("unsupported");

      const trees: HistoryTree[] = found.trees.map((tree) => ({
        tree: tree.tree,
        name: tree.name,
        state: tree.removed ? "removed" : "active",
        folders: [tree.folder, tree.spelled],
        files: new Set(
          found.surveys.find((survey) => survey.tree === tree.tree)?.files
            .flatMap((file) => (file.excluded === null ? [file.path] : [])) ?? [],
        ),
      }));
      const chats: HistoryChat[] = [];
      for (const chat of found.chats) {
        const recorded = await host.chats.read(chat.id);
        // Sharing some of the chats and not others would not be what was agreed to.
        if (!recorded) throw new TeamError("failed");
        const files = new Map<string, ChatAttachment>();
        for (const { id } of recorded.state.messages.flatMap((message) => message.attachments ?? [])) {
          const stored = await storedFile(chat.id, id);
          if (stored) files.set(id, stored);
        }
        chats.push({ tree: chat.tree, archived: chat.archived, files, ...recorded });
      }
      stopped();

      const share = `share-${randomUUID()}`;
      const scope: Scope = { ...found.scope, share };
      await mkdir(dirname(historyFile(share)), { recursive: true, mode: 0o700 });
      await chmod(dirname(historyFile(share)), 0o700);
      await save(historyFile(share), startingHistory(share, found.anchor.name, trees, chats));
      await save(scopesFile, [...scopes, { ...scope, unconfirmed: true }]);
      try {
        await createShare(share, { project, device: "host", name: "Owner" });
      } catch (error) {
        // Kept closed unless it is certain that no share was made.
        const recorded = await recordedShares().then((all) => all.includes(share), () => true);
        if (recorded || committed(share)) scopes.push(scope);
        else {
          await save(scopesFile, scopes);
          await rm(historyFile(share), { force: true });
        }
        throw error;
      }
      scopes.push(scope);
      // Should this fail, the record that now exists keeps the entry.
      await save(scopesFile, scopes).catch((error: unknown) => {
        console.error("Could not confirm the list of shared projects:", error);
      });
      return share;
    } finally {
      pending = undefined;
    }
  }

  return {
    shared,
    blocks,
    blocksSetup,

    /** Reads what is shared. Has to end before the daemon takes any work. */
    async open(): Promise<void> {
      try {
        const text = await readFile(scopesFile, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "[]";
          throw error;
        });
        const value: unknown = JSON.parse(text);
        const listed = (scope: Partial<Scope> | null) =>
          typeof scope?.share === "string" && typeof scope.root === "string" && Array.isArray(scope.trees);
        if (!Array.isArray(value) || !value.every(listed)) {
          throw new Error("Not a list of shared projects");
        }
        scopes = value as Scope[];
      } catch (error) {
        lost = true;
        console.error("Cannot tell which projects are shared, so no chat can run:", error);
      }
      if (!existsSync(join(home, "team")) && !scopes.some((scope) => scope.unconfirmed)) return;
      try {
        openJournal();
        const recorded = new Set(await recordedShares());
        // A start that was cut short before the share was made shared nothing.
        scopes = scopes.filter((scope) => !scope.unconfirmed || recorded.has(scope.share));
        for (const scope of scopes) {
          if (recorded.has(scope.share)) await transact(scope.share, () => undefined);
        }
        await finishCleanup();
      } catch (error) {
        console.error("Shared projects stay closed; the team folder is not ready:", error);
      }
    },

    preview(project: string): Promise<SharePreview> {
      return inspect(project).then((found) => found.preview);
    },

    /**
     * Shares a project as the owner saw it in the preview `consentRevision`
     * names. Waits for the host's own runs there to end.
     */
    startShare(project: string, consentRevision: string): Promise<string> {
      if (closing) return Promise.reject(new TeamError("interrupted"));
      if (transition) return Promise.reject(new TeamError("unavailable"));
      const started = change(project, consentRevision).finally(() => {
        transition = undefined;
      });
      transition = started;
      return started;
    },

    /** Gives up a start that is still waiting. Ending the runs it waited for is the caller's. */
    abandon(): void {
      closing = true;
      giveUp();
    },

    async close(): Promise<void> {
      closing = true;
      giveUp();
      await transition?.catch(() => undefined);
      if (!teamOpen) return;
      configureTeamHistory(undefined);
      await closeTeam();
    },
  };
}

export type Sharing = ReturnType<typeof createSharing>;
