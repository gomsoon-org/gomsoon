/**
 * Private copies of what a tree shares, for one run: a baseline that stays as it
 * was and a work copy that the guest is given. What the run sends back is
 * compared with the baseline and checked against what is shared now.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TeamPathSchema, type Actor } from "@gomsoon/protocol";
import {
  guarded, isBuildOutput, isProtected, openSeen, privateStorage, sameStamp, stillCurrent, treeView, type TreeView,
} from "./files.js";
import { maxBytes, maxEntries, safeLinkTarget, type ResultLink } from "./guest-files.js";
import { git, inRepositoryTerms, ruledOut, survey, type SharedEntry, type Survey } from "./ignore.js";
import { TeamError } from "./journal.js";
import { authorized } from "./roster.js";

/**
 * `root` is the work copy, a private folder of the host's. It and its baseline
 * stay until `releaseSnapshot`.
 */
export type Snapshot = { id: string; root: string; tree: string };

type Kept =
  | { path: string; type: "file"; mode: number; sha256: string }
  | { path: string; type: "link"; target: string; original: string };

/** Kept beside the copies, where nothing but the host can reach it. */
export interface SnapshotRecord {
  share: string;
  project: string;
  tree: string;
  /** The folder the copies were taken from, which has to be the same one later. */
  dev: string;
  ino: string;
  entries: Kept[];
}

export type FileChange = { path: string; change: "added" | "modified" | "deleted" };

export interface SnapshotChanges {
  files: FileChange[];
  /** When set, none of the files may be applied. */
  held: "excluded" | "unsupported" | null;
}

/** Changes to these can widen what is shared, which only the owner decides. */
const rulesFile = /(^|\/)\.(gitignore|gomsoonignore)$/i;
const chunk = 64 * 1024;

/** Copies one seen file into the given new files and returns the hash of what was copied. */
async function copy(view: TreeView, entry: SharedEntry & { type: "file" }, into: string[]) {
  const source = await openSeen(view.root, entry.path, entry.stamp);
  try {
    const hash = createHash("sha256");
    const targets = await Promise.all(into.map((path) => open(path, "wx", 0o600)));
    try {
      const buffer = Buffer.alloc(chunk);
      let total = 0n;
      for (let read; (read = (await source.read(buffer, 0, chunk)).bytesRead);) {
        const bytes = buffer.subarray(0, read);
        if ((total += BigInt(read)) > entry.stamp.size) throw new TeamError("stale");
        hash.update(bytes);
        for (const target of targets) await target.writeFile(bytes);
      }
      if (total !== entry.stamp.size || !sameStamp(await source.stat({ bigint: true }), entry.stamp)) {
        throw new TeamError("stale");
      }
    } finally {
      await Promise.all(targets.map((target) => target.close()));
    }
    return hash.digest("hex");
  } finally {
    await source.close();
  }
}

/** Whether two looks at a tree found the same things to share, under the same rules files. */
function sameInventory(first: Survey, second: Survey) {
  const rules = ({ rules }: Survey) => JSON.stringify([...rules].sort());
  if (first.entries.length !== second.entries.length || rules(first) !== rules(second)) return false;
  const later = new Map(second.entries.map((entry) => [entry.path, entry]));
  return first.entries.every((entry) => {
    const now = later.get(entry.path);
    if (entry.type === "dir") return now?.type === "dir" && now.mode === entry.mode;
    if (entry.type === "file") return now?.type === "file" && sameStamp(entry.stamp, now.stamp);
    return now?.type === "link" && now.target === entry.target && now.original === entry.original;
  });
}

/**
 * Looks again, from the host's record of the tree on, so that copies are only
 * handed out if nothing that decided them changed while they were made.
 */
async function recheck(actor: Actor, view: TreeView, found: Survey) {
  const now = await treeView(actor, view.tree);
  if (now.root !== view.root || now.dev !== view.dev || now.ino !== view.ino ||
      !sameInventory(found, await survey(now))) {
    throw new TeamError("stale");
  }
}

export function snapshot(actor: Actor, tree: string): Promise<Snapshot> {
  return guarded(() => take(actor, tree));
}

async function take(actor: Actor, tree: string): Promise<Snapshot> {
  const view = await treeView(actor, tree);
  const found = await survey(view);
  const { entries } = found;
  const size = entries.reduce((sum, entry) => sum + (entry.type === "file" ? Number(entry.stamp.size) : 0), 0);
  // What a guest takes.
  if (size > maxBytes || entries.length > maxEntries) throw new TeamError("unsupported");

  const id = randomUUID();
  const home = join(view.storage, id);
  const [base, work] = [join(home, "base"), join(home, "work")];
  await mkdir(home, { mode: 0o700 });
  try {
    await mkdir(base, { mode: 0o700 });
    await mkdir(work, { mode: 0o700 });
    const kept: Kept[] = [];
    const modes: (() => Promise<void>)[] = [];
    for (const entry of entries) {
      if (!authorized(actor)) throw new TeamError("not_allowed");
      const [before, now] = [join(base, entry.path), join(work, entry.path)];
      if (entry.type === "dir") {
        await mkdir(before, { mode: 0o700 });
        await mkdir(now, { mode: 0o700 });
        // The host can always clear its copies away again.
        modes.push(() => chmod(now, entry.mode | 0o700));
      } else if (entry.type === "file") {
        const mode = Number(entry.stamp.mode) & 0o777;
        const sha256 = await copy(view, entry, [before, now]);
        await chmod(before, mode & 0o555);
        await chmod(now, mode);
        kept.push({ path: entry.path, type: "file", mode, sha256 });
      } else {
        await symlink(entry.target, before);
        await symlink(entry.target, now);
        kept.push({ path: entry.path, type: "link", target: entry.target, original: entry.original });
      }
    }
    // Folder modes come last, so a read-only folder can still be filled.
    for (const set of modes.reverse()) await set();
    const record: SnapshotRecord = {
      share: actor.share, project: view.project, tree, dev: view.dev, ino: view.ino, entries: kept,
    };
    await writeFile(join(home, "manifest.json"), JSON.stringify(record), { mode: 0o600, flag: "wx" });
    await recheck(actor, view, found);
    stillCurrent(actor, view);
  } catch (error) {
    // Never staged, so no guest holds it.
    await rm(home, { recursive: true, force: true });
    throw error;
  }
  return { id, root: work, tree };
}

async function homeOf(taken: Snapshot): Promise<string> {
  const home = join(await privateStorage(), taken.id);
  if (!/^[0-9a-f-]{36}$/.test(taken.id) || taken.root !== join(home, "work")) throw new TeamError("not_found");
  return home;
}

/**
 * Removes both copies. Only once everything a guest staged from has been
 * collected: a collection checks its result folder against every source.
 */
export function releaseSnapshot(taken: Snapshot): Promise<void> {
  return guarded(async () => rm(await homeOf(taken), { recursive: true, force: true }));
}

type Produced = { type: "file"; full: string; mode: number } | { type: "link"; target: string } | { type: "refused" };

async function digest(path: string) {
  const hash = createHash("sha256");
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(chunk);
    for (let read; (read = (await handle.read(buffer, 0, chunk)).bytesRead);) hash.update(buffer.subarray(0, read));
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

/** The result folder is the host's own; nothing in it is followed. */
async function produced(result: string, links: ResultLink[]) {
  const found = new Map<string, Produced>();
  let unsupported = false;
  async function walk(parent: string) {
    for (const entry of await readdir(join(result, parent), { withFileTypes: true })) {
      const path = parent ? parent + "/" + entry.name : entry.name;
      const full = join(result, path);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) found.set(path, { type: "file", full, mode: (await lstat(full)).mode });
      else unsupported = true;
    }
  }
  await walk("");
  for (const link of links) {
    if (found.has(link.path)) unsupported = true;
    // Something is there, so it is not a deletion, but nothing of it can be applied.
    else if ("target" in link && safeLinkTarget(link.path, link.target)) {
      found.set(link.path, { type: "link", target: link.target });
    } else found.set(link.path, { type: "refused" });
  }
  return { found, unsupported };
}

async function differences(record: SnapshotRecord, found: Map<string, Produced>) {
  const before = new Map(record.entries.map((entry) => [entry.path, entry]));
  const files: FileChange[] = [];
  /**
   * Paths where a link appears or differs, or the guest reported something it
   * will not be taken as: nothing on the host is ever made from those.
   */
  const unmakeable = new Set<string>();
  for (const [path, item] of found) {
    const was = before.get(path);
    const same = was?.type === "link"
      ? item.type === "link" && was.target === item.target
      : was?.type === "file" && item.type === "file" && !(was.mode & 0o111) === !(item.mode & 0o111) &&
        was.sha256 === (await digest(item.full));
    if (same) continue;
    files.push({ path, change: was ? "modified" : "added" });
    if (item.type !== "file" || was?.type === "link") unmakeable.add(path);
  }
  for (const path of before.keys()) if (!found.has(path)) files.push({ path, change: "deleted" });
  return { files: files.sort((a, b) => (a.path < b.path ? -1 : 1)), unmakeable };
}

// On a Mac volume these are one name.
const folded = (path: string) => path.normalize("NFC").toLowerCase();
const parents = (path: string) => {
  const parts = path.split("/");
  return parts.map((_, at) => parts.slice(0, at + 1).join("/"));
};

/** The paths among `paths` that git would ignore, and those it cannot answer for. */
async function gitIgnores(view: TreeView, found: Survey, paths: string[]) {
  const ignored = new Set<string>();
  const unknown = new Set<string>();
  const asked = new Map<string, string[]>();
  const deepest = [...found.repositories.keys()].sort((a, b) => b.length - a.length);
  for (const path of paths) {
    const repository = deepest.find((folder) => !folder || path.startsWith(folder + "/"));
    if (repository === undefined) continue;
    const own = asked.get(repository);
    if (own) own.push(path);
    else asked.set(repository, [path]);
  }
  for (const [repository, own] of asked) {
    const names = own.map((path) => "./" + inRepositoryTerms(repository, path));
    const answer = await git(
      join(view.root, repository), ["check-ignore", "-z", "--stdin"], names.map((name) => name + "\0").join(""),
    );
    if (answer.exitCode !== 0 && answer.exitCode !== 1) {
      for (const path of own) unknown.add(path);
      continue;
    }
    const matched = new Set(answer.stdout.split("\0"));
    own.forEach((path, at) => { if (matched.has(names[at]!)) ignored.add(path); });
  }
  return { ignored, unknown };
}

/** Whether the project already has this path, shared or not. */
async function inProject(view: TreeView, found: Survey, path: string) {
  if (await lstat(join(view.root, path)).then(() => true, () => false)) return true;
  // Git may track what is not on disk at the moment.
  return [...found.repositories].some(([repository, tracked]) =>
    (!repository || path.startsWith(repository + "/")) && tracked.has(inRepositoryTerms(repository, path)));
}

/**
 * What a run changed, and whether it may be applied as a whole. `result` is the
 * folder its work was collected into, and `links` what that collection returned.
 * Anything that may not be shared now holds all of it; so does a link the run
 * made or moved, and any entry the guest reported that the host will not take.
 * Whether the owner changed the same files meanwhile is not looked at here.
 */
export function snapshotChanges(
  actor: Actor, taken: Snapshot, result: string, links: ResultLink[],
): Promise<SnapshotChanges> {
  return guarded(() => judge(actor, taken, result, links));
}

async function judge(actor: Actor, taken: Snapshot, result: string, links: ResultLink[]): Promise<SnapshotChanges> {
  const record = JSON.parse(
    await readFile(join(await homeOf(taken), "manifest.json"), "utf8").catch((error: Error) => {
      throw new TeamError("not_found", { cause: error });
    }),
  ) as SnapshotRecord;
  if (record.share !== actor.share) throw new TeamError("not_allowed");
  const view = await treeView(actor, record.tree);
  if (view.project !== record.project) throw new TeamError("not_allowed");
  if (view.dev !== record.dev || view.ino !== record.ino) throw new TeamError("stale");

  const { found: made, unsupported: strange } = await produced(result, links);
  const { files, unmakeable } = await differences(record, made);
  const current = await survey(view);
  const excluded = new Set([...current.excluded.keys()].map(folded));
  const shared = new Map(current.entries.map((entry) => [entry.path, entry.type]));

  let unsupported = strange;
  let held = false;
  const kept: FileChange[] = [];
  /** Paths that are new, or gone from the host since: the rules are asked by name. */
  const unseen: string[] = [];
  for (const file of files) {
    const { path, change } = file;
    // Build output that the project never had stays behind. A refused entry never does.
    if (change === "added" && made.get(path)!.type !== "refused" && isBuildOutput(path) &&
        !(await inProject(view, current, path))) {
      continue;
    }
    kept.push(file);
    if (!TeamPathSchema.safeParse(path).success) unsupported = true;
    else if (rulesFile.test(path) || parents(path).some((at) => excluded.has(folded(at)))) held = true;
    else if (!shared.has(path)) {
      // Writing below a link would write somewhere else.
      if (parents(path).some((at) => shared.get(at) === "link")) unsupported = true;
      else if (isProtected(path)) held = true;
      else unseen.push(path);
    }
    if (unmakeable.has(path)) unsupported = true;
  }
  const taking = await ruledOut(view.storage, current.rules, unseen.flatMap((path) =>
    parents(path).map((at) => ({ path: at, folder: at !== path }))));
  if (taking.size) held = true;
  const { ignored, unknown } = await gitIgnores(view, current, unseen.filter((path) => !view.grants.has(path)));
  if (ignored.size) held = true;
  if (unknown.size) unsupported = true;

  stillCurrent(actor, view);
  return { files: kept, held: held ? "excluded" : unsupported ? "unsupported" : null };
}
