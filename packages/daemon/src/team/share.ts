/**
 * Turning a project into a shared one, on the host alone, and the gate that
 * separates local owner chats from shared execution.
 *
 * Which folders are shared is written down before a share exists, so that no
 * moment leaves a shared folder open. Only an entry that was never confirmed,
 * and has no record, is dropped. When the list cannot be read, every folder is
 * closed.
 */
import { configureLocalChatGuard, startingSharedWork } from "./ai-access.js";
import { configureHostCatalogs, hostRuntime, type HostAI } from "./host-ai.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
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
  attachmentRef, configureTeamHistory, follow, itemsOf, sentFiles, startingHistory, teamFile,
  type Entry, type HistoryChat, type HistoryTree,
} from "./history.js";
import { insideGit, surveyFolder } from "./ignore.js";
import { committed, openTeam, recordedShares, TeamError, transact } from "./journal.js";
import { closeTeam, createShare, finishCleanup } from "./roster.js";
import { ask, deliver } from "./timeline.js";
import { configureTeamTrees, covers, createTrees, type Origin, type Trees, type TreesHost } from "./trees.js";
import { configureTeamTurns, createTurns, type TurnRuntime, type Turns } from "./turns.js";

/** What the owner is shown before agreeing. `preview` names exactly this. */
export type SharePreview = Extract<TeamResponse, { type: "preview" }>["body"];

/** One owner request can stop waiting without stopping any of the work it waits for. */
export interface StartCancellation {
  cancelled: Promise<void>;
  isCancelled(): boolean;
}

/** What no one who may only read the folder names can be left to guess. */
const NOTICES: SharePreview["notices"] = ["history", "command_output", "linux_only", "future_worktrees"];
const FILE_LIMIT = 10_000;
/** The owner is shown every attachment, so a project with more cannot be shared. */
const ATTACHMENT_LIMIT = 10_000;

export interface SharingHost {
  ai?: HostAI;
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
    /** The turn that is running in one of the host's own chats. */
    activeTurn(id: string): string | null;
    /**
     * Puts one of the host's own chats away, or brings it back, for a member who
     * did. Putting it away stops its turn, so it does nothing and says false when
     * that turn is not `stops`, with nothing awaited between looking and marking.
     */
    setArchived(id: string, archived: boolean, stops?: string): Promise<boolean>;
  };
  /** The folders of the automations that would still run. */
  automations(): Promise<string[]>;
  /** The setup commands of new worktrees that have not ended. */
  setups(): { folder: string; repository: string; ended: Promise<void> }[];
  /** What making a worktree needs of the host. Without it no shared tree is made. */
  trees?: Pick<TreesHost, "knows" | "add" | "removing">;
  /**
   * In place of publication: told of a run whose changes nothing holds, after
   * that was saved. The daemon leaves this unset, and such changes are applied.
   */
  publish?(share: string, run: string): Promise<void>;
  /** What runs a request; the real VM and provider when unset. */
  runtime?: Partial<TurnRuntime>;
}

/** One shared project, as the host keeps it. Never leaves the host. */
interface Scope {
  /** Only new shares have a known history of write permissions. */
  ownerChats?: string[];
  share: string;
  /** The workspace that was shared. */
  project: string;
  /** The project's folder. */
  root: string;
  /** git's shared folder, and where the project is inside each checkout of it. */
  repository: string | null;
  /** Which folder git's was when the owner agreed. */
  repositoryId?: string;
  rel: string;
  /**
   * `id` is which folder each was. A tree that had gone by then has none and stays closed.
   * `below` marks one whose workspace is the whole checkout around it.
   */
  trees: { tree: string; folder: string; spelled: string; id?: string; birth?: string; below?: boolean }[];
  /** Folders it was not given, and the folders each came from. */
  withheld?: { folder: string; origins: Origin[] }[];
  /** Written before the share's record was, and not yet seen to have one. */
  unconfirmed?: boolean;
}

interface Tree {
  tree: string;
  name: string;
  folder: string;
  spelled: string;
  removed: boolean;
  /** Its workspace shows the whole checkout around the folder. */
  below?: boolean;
}

const real = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
};

const folderIdentity = (path: string) => {
  try {
    const found = statSync(path, { bigint: true });
    return { id: `${found.dev}:${found.ino}`, birth: String(found.birthtimeNs) };
  } catch {
    return undefined;
  }
};

const identity = (path: string) => folderIdentity(path)?.id;

const same = (a: string, b: string): boolean => a === b || (identity(a) !== undefined && identity(a) === identity(b));

const treeName = (name: string) => name.replace(/\p{Cc}+/gu, " ").trim().slice(0, 200) || "Folder";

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
  const reading = new Map<string, Promise<unknown>>();
  let turns: Turns | undefined;
  let trees: Trees | undefined;
  /** Some share's folders cannot be told: the list is unreadable or leaves it out. */
  let unknown = false;
  /** One change of the list of shared projects at a time, so that none undoes another. */
  let listing: Promise<unknown> = Promise.resolve();

  function listed<T>(job: () => Promise<T>): Promise<T> {
    const next = listing.then(job, job);
    listing = next.catch(() => {});
    return next;
  }

  /** Adds a worktree made since to what a share covers. It opens once its workspace is listed. */
  function register(share: string, tree: string, folder: string): Promise<void> {
    return listed(async () => {
      const scope = scopes.find((found) => found.share === share);
      const found = folderIdentity(folder);
      if (!scope || !found) throw new TeamError("failed");
      const made = { tree, folder, spelled: folder, ...found, ...(scope.rel ? { below: true } : {}) };
      const next = [...scope.trees.filter((found) => found.tree !== tree), made];
      const withheld = scope.withheld?.filter((found) => found.folder !== folder);
      const changed = { ...scope, trees: next, withheld };
      await save(scopesFile, scopes.map((found) => (found === scope ? changed : found)));
      Object.assign(scope, { trees: next, withheld });
    });
  }

  /** Keeps what a worktree that was not given to a share came from, for when it is opened again. */
  function withhold(share: string, folder: string, origins: Origin[]): Promise<void> {
    return listed(async () => {
      const scope = scopes.find((found) => found.share === share);
      if (!scope) throw new TeamError("failed");
      const withheld = [...(scope.withheld ?? []).filter((found) => found.folder !== folder), { folder, origins }];
      await save(scopesFile, scopes.map((found) => (found === scope ? { ...scope, withheld } : found)));
      scope.withheld = withheld;
    });
  }

  const ended = (scope: Scope) => committed(scope.share)?.ended === true;
  const active = () => scopes.filter((scope) => !ended(scope));

  /** Whether a folder is shared. Most operations remain blocked even on a read-only share. */
  const shared = (folder: string): boolean => lost || active().some((scope) => matches(scope, folder));
  /** The same, or about to be: no new personal work may begin there. */
  const blocks = (folder: string): boolean => shared(folder) || (pending !== undefined && matches(pending, folder));
  // A former writer may have left executable files behind. Revoking access does
  // not make a previously writable project safe for the owner's personal tools.
  function localScope(folder: string) {
    if (lost || unknown || closing || (pending && matches(pending, folder))) return;
    const found = active().filter(scope => matches(scope, folder));
    const scope = found[0];
    if (found.length !== 1 || !scope || !Array.isArray(scope.ownerChats) || scope.unconfirmed || startingSharedWork(scope.share)) return;
    const record = committed(scope.share);
    if (!record || record.project !== scope.project || record.everGrantedAI || record.runs?.length || record.publications.length ||
        record.members.some(m => m.role !== "owner" && m.aiAccess)) return;
    const tree = scope.trees.find(t => t.folder === folder && !t.below);
    const current = folderIdentity(folder);
    if (!tree || !current || current.id !== tree.id || current.birth !== tree.birth || real(folder) !== folder) return;
    if (scope.repository && (identity(scope.repository) !== scope.repositoryId || !isWorktreeOf(folder, scope))) return;
    return { scope, tree };
  }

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
    configureTeamHistory({ read: readInTurn, file: referredFile, append });
    const runtime = host.ai ? hostRuntime(host.ai, share => {
      const scope = active().find(item => item.share === share);
      if (!scope) throw new TeamError("not_allowed");
      return scope.repository ? "repo:" + scope.repository : scope.project;
    }) : host.runtime;
    configureHostCatalogs(runtime?.catalogs);
    configureLocalChatGuard(share => {
      const scope = active().find(s => s.share === share);
      return !!scope && host.chats.list().some(chat => host.chats.isBusy(chat.id) && matches(scope, chat.cwd));
    });
    turns = createTurns({
      read: readInTurn,
      append,
      upload: storedFile,
      hold: (chat, ids) => uploads.reserve(chat, ids),
      knows: (chat) => host.chats.list().some((found) => found.id === chat),
      turn: (chat) => host.chats.activeTurn(chat) ?? undefined,
      setArchived: (chat, archived, stops) => host.chats.setArchived(chat, archived, stops),
      ask,
      publish: host.publish?.bind(host),
      runtime,
    });
    configureTeamTurns(turns);
    if (host.trees) {
      trees = createTrees({
        ...host.trees,
        listed: (tree) => host.workspaces.allWorkspaces().some((workspace) => workspace.id === tree),
        used: (folder) => [...host.workspaces.allWorkspaces(), ...host.chats.list()]
          .some(({ cwd }) => inside(folder, cwd)),
        root: join(home, "worktrees"),
        scopes: () => scopes,
        register,
        withhold,
        announce: readInTurn,
      });
      configureTeamTrees(trees);
    }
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
    const members = new Map<string, string>();
    for (const event of saved) {
      if (event.type === "state" && event.body.of === "member") members.set(event.body.member, event.body.state);
      if (event.type === "state" && event.body.of === "tree") trees.set(event.body.tree, event.body);
      if (event.type === "chat" && event.body.of === "chat") chats.set(event.body.chat, event.body);
    }
    const changes: Parameters<typeof follow>[2] = [];
    // Who joined, left or was removed: the record says it, and members are told once.
    for (const { id, name, role, state } of committed(share)?.members ?? []) {
      const now = state === "active" ? "joined" : state;
      if (members.get(id) !== now) {
        changes.push({ type: "state", body: { of: "member", member: id, name, role, state: now } });
      }
    }
    // Worktrees made since sharing are told of once their workspace is listed.
    for (const made of scope.trees) {
      if (trees.has(made.tree)) continue;
      const workspace = host.workspaces.allWorkspaces().find((w) => w.id === made.tree && !w.archivedAt);
      if (!workspace || !(await lstat(made.folder).catch(() => null))) continue;
      const name = treeName(workspace.name);
      changes.push({ type: "state", body: { of: "tree", tree: made.tree, name, revision: 0, state: "active" } });
    }
    for (const tree of trees.values()) {
      const folder = scope.trees.find((found) => found.tree === tree.tree)?.folder;
      const gone = !!folder && !(await lstat(folder).catch(() => null));
      if (gone && tree.state === "active") changes.push({ type: "state", body: { ...tree, state: "removed" } });
    }
    // A chat made for the team is not one of the host's, so only the history knows about it.
    const own = new Set(chats.size ? host.chats.list().map((chat) => chat.id) : []);
    for (const chat of chats.values()) {
      if (!own.has(chat.chat)) continue;
      const archived = host.chats.isArchived(chat.chat);
      if (archived !== chat.archived) changes.push({ type: "chat", body: { ...chat, archived } });
    }
    // Only chats explicitly continued here enter the log. Do not ingest late
    // imports, unrelated workspaces or a partially streamed response.
    if (scope.ownerChats?.length) {
      const known = new Set(saved.flatMap(event => {
        if (event.type !== "chat") return [];
        const b = event.body;
        return b.of === "message" ? [b.message] : b.of === "tool" ? [b.call] : [];
      }));
      for (const id of scope.ownerChats) {
        if (host.chats.isBusy(id)) continue;
        const chat = await host.chats.read(id);
        if (!chat || chat.state.sessionId !== id || chat.state.activeTurnId) continue;
        const tree = scope.trees.find(t => t.folder === chat.state.cwd && !t.below);
        if (!tree || !(await treeRoot(scope.project, tree.tree))) continue;
        const files = new Map<string, ChatAttachment>();
        for (const file of new Set(sentFiles(chat.state))) {
          const stored = await storedFile(id, file);
          if (stored) files.set(file, stored);
        }
        if (host.chats.isBusy(id)) continue;
        for (const body of itemsOf({ ...chat, tree: tree.tree, archived: host.chats.isArchived(id), files }, {
          tree: tree.tree, name: "", state: "active", folders: [tree.folder, tree.spelled], files: new Set(),
        })) {
          if (body.of === "chat" ? chats.has(id) : body.of === "message" ? known.has(body.message)
            : body.of === "tool" ? known.has(body.call) : true) continue;
          changes.push({ type: "chat", body });
        }
      }
    }
    if (!changes.length) return saved;
    const events = follow(share, saved, changes);
    await save(historyFile(share), events);
    deliver(share, events.slice(saved.length));
    return events;
  }

  /** One read or write of a share's history at a time, so that no two add to the same end. */
  function inTurn<T>(share: string, job: () => Promise<T>): Promise<T> {
    const next = (reading.get(share) ?? Promise.resolve()).catch(() => {}).then(() => guarded(job));
    reading.set(share, next);
    return next;
  }

  const readInTurn = (share: string): Promise<TeamEvent[]> => inTurn(share, () => read(share));

  /** `allow` is asked right before the events are added; when it says no, none are. */
  function append(share: string, request: string, entries: Entry[], allow?: () => boolean): Promise<void> {
    return inTurn(share, async () => {
      const saved = await read(share);
      if (allow && !allow()) return;
      const events = follow(share, saved, entries, request);
      await save(historyFile(share), events);
      deliver(share, events.slice(saved.length));
    });
  }

  /** Whether a folder is the project's place in one of its repository's checkouts. */
  function isWorktreeOf(folder: string, { repository, rel }: Pick<Scope, "repository" | "rel">): boolean {
    const checkout = repository === null ? undefined : checkoutsOf(folder)[0];
    return !!checkout && same(checkout.commonDir, repository!) && same(folder, join(checkout.top, rel));
  }

  /** A folder opened in the app that is a worktree of a shared project joins it once checked. */
  async function opened({ id, cwd }: { id: string; cwd: string }): Promise<void> {
    if (!trees || !scopes.some((scope) => scope.repository !== null)) return;
    const folder = real(cwd);
    const checkout = checkoutsOf(folder)[0];
    if (!checkout) return;
    const adopted = await trees.adopt(id, checkout.top, checkout.commonDir, { opened: folder });
    for (const warning of adopted.warnings) console.warn(warning);
    await adopted.announce();
  }

  /**
   * The folders the owner agreed to, and worktrees made or opened since that
   * passed the check. Another folder put where one of them or its repository was
   * is neither: it stays closed until the owner agrees to it.
   */
  async function treeRoot(project: string, tree: string) {
    const scope = active().find((found) => found.project === project);
    const workspace = host.workspaces.allWorkspaces().find((found) => found.id === tree && !found.archivedAt);
    if (!scope || !workspace) return undefined;
    const listedAt = real(workspace.cwd);
    const approved = scope.trees.find((found) => found.tree === tree);
    const folder = approved?.below ? approved.folder : listedAt;
    // A shared folder inside a checkout has to be that very folder, not led to by a link.
    if (approved?.below && (real(folder) !== folder || !inside(listedAt, folder))) return undefined;
    // Its removal is under way, and may yet be refused.
    if (host.trees?.removing(folder)) throw new TeamError("unavailable");
    const found = folderIdentity(folder);
    if (!found || (scope.repository !== null && identity(scope.repository) !== scope.repositoryId)) return undefined;
    // Nothing but the very folder that was agreed to or checked.
    if (approved?.id !== found.id) return undefined;
    // The filesystem may reuse the inode after removal. Older records only have the ID.
    if (approved.birth !== undefined && approved.birth !== found.birth) return undefined;
    if (scope.repository !== null && !isWorktreeOf(folder, scope)) return undefined;
    const [dev = "", ino = ""] = found.id.split(":");
    return { path: folder, dev, ino, birth: found.birth };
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
    /** Worktrees of the project that have gone, and other folders that no one can place any more. */
    const gone: string[] = [];
    const unknown = new Set<string>();
    let unplaced = 0;
    const chats = host.chats.list();
    /**
     * The project's folder in another checkout that a workspace shows as a whole,
     * when it is a real folder there that no link leads to.
     */
    const under = (workspace: WorkspaceRecord): string | undefined => {
      const top = real(workspace.cwd);
      if (!rel || checkoutsOf(top)[0]?.top !== top) return undefined;
      const folder = join(top, rel);
      const there = real(folder) === folder && lstatSync(folder, { throwIfNoEntry: false })?.isDirectory();
      return there && isWorktreeOf(folder, { repository, rel }) ? folder : undefined;
    };
    // The shared workspace first, then those in use, and one of the very folder
    // before one around it, so that one folder is one tree.
    const rank = (w: WorkspaceRecord) => (w.archivedAt ? 2 : 0) + (under(w) ? 1 : 0);
    const ordered = [anchor, ...workspaces.map((w) => [rank(w), w] as const).sort((a, b) => a[0] - b[0])
      .map(([, w]) => w)];
    for (const workspace of new Set(ordered)) {
      const present = identity(workspace.cwd) !== undefined;
      const at = real(workspace.cwd);
      const removed =
        !present && !!repository && !!workspace.worktree && same(real(workspace.worktree.commonDir), repository);
      if (removed) gone.push(at);
      const below = present && workspace !== anchor ? under(workspace) : undefined;
      // Of a worktree that has gone, too, only the project's own folder is taken.
      const folder = removed ? join(at, rel) : below ?? at;
      if (trees.some((tree) => same(tree.folder, folder))) continue;
      const worktree = present && isWorktreeOf(folder, { repository, rel });
      if (workspace === anchor || worktree || removed) {
        const spelled = removed || below ? join(workspace.cwd, rel) : workspace.cwd;
        trees.push({ tree: workspace.id, name: workspace.name, folder, spelled, removed, below: !!below });
      } else if (!present && repository && !workspace.worktree) {
        // Nothing says any more whether this folder belonged to the project.
        unknown.add(workspace.cwd);
      }
    }

    const scope: Scope = {
      share: "", project, root, repository, rel,
      repositoryId: repository === null ? undefined : identity(repository),
      trees: trees.map(({ tree, folder, spelled, below }) => ({ tree, folder, spelled, ...(below ? { below } : {}) })),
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
      else if (matches(scope, chat.cwd) || unknown.has(chat.cwd) || gone.some((at) => inside(at, chat.cwd))) {
        unplaced += 1;
      }
    }
    taken.sort((a, b) => (a.id < b.id ? -1 : 1));

    const surveys = [];
    for (const tree of trees) {
      if (!tree.removed) surveys.push({ tree: tree.tree, ...(await surveyFolder(project, tree.tree, tree.folder, copies)) });
    }
    const files = surveys.flatMap(({ tree, files }) => files.map((file) => ({ tree, ...file })));
    // The folders that were looked through are the ones that will stay open.
    for (const tree of scope.trees) {
      const seen = surveys.find((survey) => survey.tree === tree.tree);
      if (seen) {
        tree.id = `${seen.dev}:${seen.ino}`;
        tree.birth = seen.birth;
      }
    }
    // Read once: what the owner is shown of these records is what is shared from them.
    const records: (HistoryChat & { sent: string })[] = [];
    const attachments: SharePreview["attachments"] = [];
    for (const chat of taken) {
      const recorded = await host.chats.read(chat.id);
      // Sharing some of the chats and not others would not be what was agreed to.
      if (!recorded) throw new TeamError("failed");
      const sent = sentFiles(recorded.state);
      const stored = new Map<string, ChatAttachment>();
      for (const id of new Set(sent)) {
        const file = await storedFile(chat.id, id);
        if (!file) continue;
        stored.set(id, file);
        attachments.push({ tree: chat.tree, chat: chat.id, ...teamFile(chat.id, id, file) });
      }
      records.push({ ...recorded, tree: chat.tree, archived: chat.archived, files: stored, sent: sent.join() });
    }
    if (attachments.length > ATTACHMENT_LIMIT) throw new TeamError("unsupported");
    const automations = (await host.automations()).filter((folder) => matches(scope, folder)).length;

    const preview: SharePreview = {
      // Everything shown that sharing would take in: the folders, their files and the chats.
      preview: `p-${digest({
        project, surveys, taken, unplaced, attachments, repository: scope.repositoryId,
        trees: trees.map((tree) => [tree.tree, tree.removed]),
      }).slice(0, 48)}`,
      policy: 0,
      trees: trees.map(({ tree, name }) => ({
        tree,
        name: treeName(name),
        chats: taken.filter((chat) => chat.tree === tree).length,
        archived: taken.filter((chat) => chat.tree === tree && chat.archived).length,
      })),
      attachments,
      files: files.slice(0, FILE_LIMIT),
      omitted: surveys.reduce((sum, found) => sum + found.omitted, Math.max(0, files.length - FILE_LIMIT)),
      unplaced,
      runs: taken.filter((chat) => host.chats.isBusy(chat.id)).length +
        host.setups().filter((setup) => reaches(scope, setup)).length,
      automations,
      notices: NOTICES,
    };
    return { anchor, scope, trees, records, surveys, preview };
  }

  async function change(project: string, consentRevision: string, cancel?: StartCancellation): Promise<string> {
    const stopped = () => {
      if (closing || cancel?.isCancelled()) throw new TeamError("interrupted");
    };
    stopped();
    const first = await inspect(project);
    if (first.preview.preview !== consentRevision) throw new TeamError("stale");
    // An automation that would run in the shared project has to be paused by the owner first.
    if (first.preview.automations) throw new TeamError("unsupported");
    openJournal();

    stopped();
    const cancelled = cancel ? Promise.race([cancel.cancelled, abandoned]) : abandoned;
    pending = first.scope;
    try {
      await Promise.race([host.workspaces.settled(), cancelled]);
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
        await Promise.race([Promise.all(running), cancelled]);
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
      // A record can be the chat itself, so look once more that no file has joined it.
      if (found.records.some(({ state, sent }) => sentFiles(state).join() !== sent)) throw new TeamError("stale");

      const share = `share-${randomUUID()}`;
      const scope: Scope = { ...found.scope, share, ownerChats: [] };
      const history = startingHistory(share, found.anchor.name, trees, found.records);
      await mkdir(dirname(historyFile(share)), { recursive: true, mode: 0o700 });
      await chmod(dirname(historyFile(share)), 0o700);
      stopped();
      await save(historyFile(share), history);
      await listed(async () => {
        await save(scopesFile, [...scopes, { ...scope, unconfirmed: true }]);
        try {
          await createShare(share, { project, device: "host", name: "Owner" }, stopped);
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
      });
      return share;
    } finally {
      pending = undefined;
    }
  }

  return {
    shared,
    blocks,
    allowsOwnerChat: (folder: string) => !!localScope(folder),
    async trackOwnerChat(folder: string, id: string) {
      if (!blocks(folder)) return;
      await listed(async () => {
        const local = localScope(folder);
        if (!local) throw new TeamError("not_allowed");
        const { scope } = local;
        if (scope.ownerChats!.includes(id)) return;
        const ownerChats = [...scope.ownerChats!, id];
        await save(scopesFile, scopes.map(s => s === scope ? { ...scope, ownerChats } : s));
        scope.ownerChats = ownerChats;
      });
    },
    finished(id: string) {
      const scope = active().find(s => s.ownerChats?.includes(id));
      if (scope && !closing) void host.chats.waitForIdle(id).then(() => {
        if (!closing && !ended(scope)) return readInTurn(scope.share);
      }).catch(() => console.warn("Could not refresh a shared chat"));
    },
    blocksSetup,
    /** What the worktree service asks. With nothing shared there is nothing to say. */
    trees: {
      opened,
      adopt: (workspace: string, path: string, repository: string, from: { source: string; base?: string | null }) =>
        trees
          ? trees.adopt(workspace, path, repository, from)
          : Promise.resolve({ warnings: [], announce: async () => {} }),
      async held(workspaces: string[], folder?: string): Promise<boolean> {
        if (unknown) return true;
        if (trees) return trees.held(workspaces, folder);
        // With no records to ask, nothing a share covers is taken away.
        const gone = new Set(workspaces);
        return scopes.some((scope) => covers(scope, gone, folder));
      },
    },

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
        lost = unknown = true;
        console.error("Cannot tell which projects are shared, so no chat can run:", error);
      }
      // A link that leads nowhere is still something in the team folder's place.
      const team = lstatSync(join(home, "team"), { throwIfNoEntry: false });
      if (!team && !scopes.some((scope) => scope.unconfirmed)) return;
      let counted = false;
      try {
        openJournal();
        const recorded = new Set(await recordedShares());
        counted = true;
        // A start that was cut short before the share was made shared nothing.
        scopes = scopes.filter((scope) => !scope.unconfirmed || recorded.has(scope.share));
        // Every share still in force has to be on the list, or what it covers cannot be told.
        let broken: unknown;
        for (const share of recorded) {
          try {
            const record = await transact(share, ({ ended, project }) => ({ ended, project }));
            if (!record.ended && !scopes.some((scope) => scope.share === share && scope.project === record.project)) {
              unknown = true;
              throw new Error("A shared project is missing from the list");
            }
          } catch (error) {
            // One that is on the list says what it covers, whatever its record says.
            unknown ||= !scopes.some((scope) => scope.share === share);
            broken = error;
          }
        }
        if (broken) throw broken;
      } catch (error) {
        lost = true;
        unknown ||= !counted;
        console.error("Cannot check which projects are shared, so no chat can run:", error);
      }
      // Clearing up only takes away, so it is tried even then.
      if (teamOpen) {
        await finishCleanup().catch((error: unknown) => {
          console.error("Some of what a closed share left is not cleared yet:", error);
        });
        // Runs that the last daemon did not see end are told as interrupted, never run again.
        for (const scope of lost ? [] : scopes) {
          await turns?.recover(scope.share).catch((error: unknown) => {
            console.error("Could not record how earlier shared runs ended:", error);
          });
        }
      }
    },

    /** Additional registered worktrees, including those opened since the project was shared. */
    covered(share: string): string[] {
      const scope = active().find(item => item.share === share);
      return scope ? scope.trees.map(item => item.tree).filter(id => id !== scope.project) : [];
    },

    preview(project: string): Promise<SharePreview> {
      return inspect(project).then((found) => found.preview);
    },

    /**
     * Shares a project as the owner saw it in the preview `consentRevision`
     * names. Waits for the host's own runs there to end.
     */
    startShare(project: string, consentRevision: string, cancel?: StartCancellation): Promise<string> {
      if (closing) return Promise.reject(new TeamError("interrupted"));
      if (transition) return Promise.reject(new TeamError("unavailable"));
      const started = change(project, consentRevision, cancel).finally(() => {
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
      // Before the record closes: what runs have done is collected and saved first.
      await turns?.close();
      configureTeamTurns(undefined);
      configureLocalChatGuard();
      configureHostCatalogs();
      configureTeamTrees(undefined);
      configureTeamHistory(undefined);
      await closeTeam();
    },
  };
}

export type Sharing = ReturnType<typeof createSharing>;
