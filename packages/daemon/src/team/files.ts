/**
 * Which names a shared project may hand out at all, which folder of the host a
 * tree is, and what the owner has let through one by one. Folders are found only
 * through the host's own records: a request names a tree by ID, never by path.
 */
import { constants, statSync, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readlink, realpath, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { TeamIdSchema, TeamPathSchema, type Actor } from "@gomsoon/protocol";
import { committed, openShares, TeamError, transact, type ApplicationPhase, type TeamState } from "./journal.js";
import { authorized, permits, requireOwner } from "./roster.js";

/** Version control, secrets and build output. Nothing the project or the owner says opens these. */
const protectedName = /^(\.env(\..*)?|.*\.(pem|key)|node_modules|dist|\.ds_store|\.git)$/is;

export const isProtected = (path: string) => path.split("/").some((part) => protectedName.test(part));

/** What a run may create and leave behind without it being a change to the project. */
export const isBuildOutput = (path: string) =>
  path.split("/").some((part) => /^(node_modules|dist)$/i.test(part)) || /(^|\/)\.ds_store$/i.test(path);

/** `ignored` is git's word for an untracked file, the one thing the owner can overrule. */
export function fileScope(path: string, ignored: boolean, ownerAllowed: boolean): "include" | "exclude" {
  return isProtected(path) || (ignored && !ownerAllowed) ? "exclude" : "include";
}

export interface TeamFilesHost {
  /**
   * The folder of one tree of a shared project, from the host's own records, and
   * which folder that has to be; nothing when the project has no such tree.
   */
  treeRoot(project: string, tree: string): Promise<{ path: string; dev: string; ino: string; birth?: string } | undefined>;
  /** A folder of the host's own, outside every project, for copies of shared files. */
  storage: string;
}

let host: TeamFilesHost | undefined;

/** Installed once by the daemon, never from a workspace or client request. */
export function configureTeamFiles(files: TeamFilesHost): void {
  host = files;
}

export const within = (parent: string, child: string) => child === parent || child.startsWith(parent + sep);

/** Whether a tree with a change at this point holds it whole or not at all. */
export const readable = (phase: ApplicationPhase): boolean => phase === "prepared" || phase === "done";

/** One use of a folder that is going on. `over` settles when it ends. */
interface Use {
  root: string;
  over: Promise<void>;
}

const readers = new Set<Use>();
const writers = new Set<Use>();

/** Which folder is at a path now. */
function folderAt(path: string): string | undefined {
  try {
    const found = statSync(path, { bigint: true, throwIfNoEntry: false });
    return found && `${found.dev}:${found.ino}`;
  } catch {
    return undefined;
  }
}

/** Those using a folder that is, holds or lies in `root`. */
const meeting = (uses: Set<Use>, root: string) =>
  [...uses].filter((use) => within(use.root, root) || within(root, use.root)).map((use) => use.over);

async function using<T>(uses: Set<Use>, root: string, work: () => Promise<T>): Promise<T> {
  let end = () => {};
  const use = { root, over: new Promise<void>((resolve) => { end = resolve; }) };
  uses.add(use);
  try {
    return await work();
  } finally {
    uses.delete(use);
    end();
  }
}

/** What has a change in part, here or after a restart, until it is brought to rest. */
const unfinished = () => openShares()
  .flatMap((state) => state.applications?.filter((found) => !readable(found.phase)) ?? []);

/** The folders that hold a change in part, each by which one it is, wherever it now is. */
export const tornFolders = (): Set<string> => new Set(unfinished().map((found) => found.folder));

/**
 * Whether the folder at `root`, or one inside or around it, holds a change in
 * part: one still at the path it was written at, or one that is `root` or above
 * it under another path.
 */
export function partial(root: string): boolean {
  const open = unfinished();
  if (!open.length) return false;
  const around = new Set<string | undefined>();
  for (let at = root; ; at = dirname(at)) {
    around.add(folderAt(at));
    if (dirname(at) === at) break;
  }
  return open.some((found) => around.has(found.folder) ||
    ((within(found.root, root) || within(root, found.root)) && folderAt(found.root) === found.folder));
}

/**
 * Looks at the files of a tree, whose real folder is `root`, while nothing is
 * being written there. Refused when a change is in it in part, which also holds
 * after a restart. `work` must not ask for this again: a writer that is waiting
 * in between would never get its turn.
 */
export async function reading<T>(root: string, work: () => Promise<T>): Promise<T> {
  for (let busy; (busy = meeting(writers, root)).length;) await Promise.all(busy);
  // Nothing is awaited from here until the folder is taken.
  if (partial(root)) throw new TeamError("unavailable");
  return using(readers, root, work);
}

/** Writes a tree while nothing else reads or writes it. Those who come later wait. */
export async function writing<T>(root: string, work: () => Promise<T>): Promise<T> {
  for (let busy; (busy = meeting(writers, root)).length;) await Promise.all(busy);
  return using(writers, root, async () => {
    await Promise.all(meeting(readers, root));
    return work();
  });
}

/** Runs `work`, leaving only a code behind if it fails: a message could carry a path. */
export const guarded = <T>(work: () => Promise<T>): Promise<T> => work().catch((error: unknown) => {
  throw error instanceof TeamError ? error : new TeamError("failed", { cause: error });
});

/** The private folder for copies, made if need be. It may not touch `root`. */
export async function privateStorage(root?: string, configured = host?.storage): Promise<string> {
  if (!configured) throw new TeamError("unavailable");
  const wanted = resolve(configured);
  // Checked before making it, so that nothing is ever created in a project.
  if (root && within(root, wanted)) throw new TeamError("failed");
  await mkdir(wanted, { recursive: true, mode: 0o700 });
  const info = await lstat(wanted);
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.()) throw new TeamError("failed");
  const storage = await realpath(wanted);
  if (root && (within(root, storage) || within(storage, root))) throw new TeamError("failed");
  return storage;
}

/** One tree as one actor may see it now. */
export interface TreeView {
  project: string;
  tree: string;
  /** The tree's real folder, and the storage that is apart from it. */
  root: string;
  storage: string;
  dev: string;
  ino: string;
  /** What the owner let through in this tree, and the version of all such grants. */
  grants: ReadonlySet<string>;
  policy: number;
}

const grantsOf = (state: Readonly<TeamState>) => state.fileGrants ?? { policy: 0, grants: [] };

/** Checks the actor's access before any folder is looked at. */
export async function treeView(actor: Actor, tree: string): Promise<TreeView> {
  const seen = await transact(actor.share, (state) => {
    if (!permits(state, actor)) throw new TeamError("not_allowed");
    const { policy, grants } = grantsOf(state);
    return { project: state.project, policy, grants: grants.filter((g) => g.tree === tree).map((g) => g.path) };
  });
  if (!host) throw new TeamError("unavailable");
  const named = TeamIdSchema.safeParse(tree).success ? await host.treeRoot(seen.project, tree) : undefined;
  if (!named) throw new TeamError("not_found");
  const root = await realpath(named.path);
  const info = await lstat(root, { bigint: true });
  if (!info.isDirectory()) throw new TeamError("failed");
  // Another folder put there since the host looked is not the one it answered for.
  if (named.birth !== undefined && String(info.birthtimeNs) !== named.birth) throw new TeamError("not_found");
  if (String(info.dev) !== named.dev || String(info.ino) !== named.ino) throw new TeamError("not_found");
  return {
    project: seen.project, tree, root, storage: await privateStorage(root), dev: String(info.dev), ino: String(info.ino),
    grants: new Set(seen.grants), policy: seen.policy,
  };
}

/** The check to make right before handing anything over, with nothing awaited after it. */
export function stillCurrent(actor: Actor, view: TreeView): void {
  if (!authorized(actor)) throw new TeamError("not_allowed");
  if (grantsOf(committed(actor.share)!).policy !== view.policy) throw new TeamError("stale");
}

/**
 * Lets one ignored file through, or takes that back. `policy` is the version of
 * the grants that the owner was looking at. Returns the version it is now.
 */
export function grantFile(
  owner: Actor, change: { op: "grant" | "withdraw"; tree: string; path: string; policy: number },
): Promise<number> {
  return guarded(() => changeGrant(owner, change));
}

async function changeGrant(
  owner: Actor, { op, tree, path, policy }: { op: "grant" | "withdraw"; tree: string; path: string; policy: number },
): Promise<number> {
  if (!TeamPathSchema.safeParse(path).success) throw new TeamError("invalid");
  await transact(owner.share, (state) => requireOwner(state, owner));
  await treeView(owner, tree);
  if (op === "grant" && isProtected(path)) throw new TeamError("not_allowed");
  return transact(owner.share, (state) => {
    requireOwner(state, owner);
    const current = grantsOf(state);
    if (current.policy !== policy) throw new TeamError("stale");
    const others = current.grants.filter((g) => g.tree !== tree || g.path !== path);
    const granted = others.length < current.grants.length;
    if (granted === (op === "grant")) return policy;
    state.fileGrants = { policy: policy + 1, grants: op === "grant" ? [...others, { tree, path }] : others };
    return policy + 1;
  });
}

/** What tells one version of one file from any other. */
export type Stamp = Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "nlink">;

export const sameStamp = (a: Stamp, b: Stamp) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs &&
  a.mode === b.mode && a.nlink === b.nlink;

// macOS refuses a link anywhere in the path with this, not only at its end.
const noLinkAnywhere = 0x20000000;

/**
 * Opens the file that was seen at `path`, and only that: nothing reached through
 * a link and nothing put in its place since. `root` must be a real path.
 */
export async function openSeen(root: string, path: string, seen: Stamp): Promise<FileHandle> {
  const full = join(root, path);
  const mac = process.platform === "darwin";
  const handle = await open(full, constants.O_RDONLY | constants.O_NONBLOCK | (mac ? noLinkAnywhere : constants.O_NOFOLLOW))
    .catch((error: Error) => { throw new TeamError("stale", { cause: error }); });
  try {
    // Linux names the file a handle really is, whatever path led there.
    if (!mac && (await readlink("/proc/self/fd/" + handle.fd)) !== full) throw new TeamError("stale");
    if (!sameStamp(await handle.stat({ bigint: true }), seen)) throw new TeamError("stale");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
