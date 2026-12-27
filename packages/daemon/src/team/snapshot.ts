/**
 * Private copies of what a tree shares, for one run: a baseline that stays as it
 * was and a work copy that the guest is given. What the run sends back is
 * compared with the baseline and checked against what is shared now.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, readFile, rm, symlink, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { TeamPathSchema, type Actor } from "@gomsoon/protocol";
import {
  guarded, isBuildOutput, isProtected, openSeen, privateStorage, reading, sameStamp, stillCurrent, treeView,
  type TreeView,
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

/**
 * Copies one seen file into the given new files and returns the hash of what was
 * copied. `settle` is handed each new file still open, however the copy went.
 */
export async function copySeen(
  view: Pick<TreeView, "root">, entry: SharedEntry & { type: "file" }, into: string[],
  settle?: (file: FileHandle) => Promise<void>,
) {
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
      await Promise.all(targets.map(async (target) => {
        try {
          await settle?.(target);
        } finally {
          await target.close();
        }
      }));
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
  return reading(view.root, () => copyTree(actor, view));
}

async function copyTree(actor: Actor, view: TreeView): Promise<Snapshot> {
  const tree = view.tree;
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
        const sha256 = await copySeen(view, entry, [before, now]);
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

export type Produced = { type: "file"; full: string; mode: number } | { type: "link"; target: string } | { type: "refused" };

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
export const folded = (path: string) => path.normalize("NFC").toLowerCase();
export const parents = (path: string) => {
  const parts = path.split("/");
  return parts.map((_, at) => parts.slice(0, at + 1).join("/"));
};

/**
 * The paths among `paths` that git would ignore, and those it cannot answer for.
 * Every source of exclusions counts, the host user's own global ones included.
 */
export async function gitIgnores(view: TreeView, found: Survey, paths: string[]) {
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

/** One look at a run's work and at its tree as it is now. */
export interface Review extends SnapshotChanges {
  record: SnapshotRecord;
  view: TreeView;
  current: Survey;
  /** What the run left at each path; nothing where it deleted. */
  made: Map<string, Produced>;
  /** Paths that are not shared now, and so may not be written. */
  barred: Set<string>;
  /** Paths that cannot be written whatever is shared. */
  unfit: Set<string>;
  /** Changed rules files, which may only be found to be in place already. */
  rules: Set<string>;
  /** Names that are not to be told to members. */
  unnamed: Set<string>;
  /** The run left something that is no file of the tree at all. */
  strange: boolean;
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
  return reviewChanges(actor, taken, result, links).then(({ files, held }) => ({ files, held }));
}

/**
 * Everything a result changed against its snapshot, by name, without asking the
 * project what is shared now. Only for the host's own owner, whose files these are.
 */
export function changedFiles(taken: Snapshot, result: string, links: ResultLink[]): Promise<FileChange[]> {
  return guarded(async () => {
    const { record } = await readSnapshot(taken);
    return (await differences(record, (await produced(result, links)).found)).files;
  });
}

/** The record of a snapshot, from the host's own folder for it. */
export function readSnapshot(taken: Snapshot): Promise<{ home: string; record: SnapshotRecord }> {
  return guarded(async () => {
    const home = await homeOf(taken);
    const text = await readFile(join(home, "manifest.json"), "utf8").catch((error: Error) => {
      throw new TeamError("not_found", { cause: error });
    });
    return { home, record: JSON.parse(text) as SnapshotRecord };
  });
}

/** `snapshotChanges` with everything it looked at, for comparing and applying. */
export function reviewChanges(actor: Actor, taken: Snapshot, result: string, links: ResultLink[]): Promise<Review> {
  return guarded(async () => {
    const { record } = await readSnapshot(taken);
    if (record.share !== actor.share) throw new TeamError("not_allowed");
    const view = await treeView(actor, record.tree);
    return reading(view.root, () => judge(record, view, actor, result, links));
  });
}

/** `reviewChanges` for whoever is already reading or writing the tree of `view`. */
export async function judge(
  record: SnapshotRecord, view: TreeView, actor: Actor, result: string, links: ResultLink[],
): Promise<Review> {
  if (view.project !== record.project) throw new TeamError("not_allowed");
  if (view.dev !== record.dev || view.ino !== record.ino) throw new TeamError("stale");

  const { found: made, unsupported: strange } = await produced(result, links);
  const { files, unmakeable } = await differences(record, made);
  const current = await survey(view);
  const excluded = new Set([...current.excluded.keys()].map(folded));
  const shared = new Map(current.entries.map((entry) => [entry.path, entry.type]));

  const [barred, unfit, rules] = [new Set<string>(), new Set<string>(), new Set<string>()];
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
    if (!TeamPathSchema.safeParse(path).success) unfit.add(path);
    else if (parents(path).some((at) => excluded.has(folded(at)))) barred.add(path);
    else if (rulesFile.test(path)) rules.add(path);
    else if (!shared.has(path)) {
      // Writing below a link would write somewhere else.
      if (parents(path).some((at) => shared.get(at) === "link")) unfit.add(path);
      else if (isProtected(path)) barred.add(path);
      else unseen.push(path);
    }
    if (unmakeable.has(path)) unfit.add(path);
  }
  const taking = await ruledOut(view.storage, current.rules, unseen.flatMap((path) =>
    parents(path).map((at) => ({ path: at, folder: at !== path }))));
  const { ignored, unknown } = await gitIgnores(view, current, unseen.filter((path) => !view.grants.has(path)));
  for (const path of unseen) {
    if (ignored.has(path) || parents(path).some((at) => taking.has(at))) barred.add(path);
    if (unknown.has(path)) unfit.add(path);
  }

  stillCurrent(actor, view);
  const held = barred.size || rules.size ? "excluded" : strange || unfit.size ? "unsupported" : null;
  const unnamed = new Set([...barred, ...unknown]);
  return { files: kept, held, record, view, current, made, barred, unfit, rules, unnamed, strange };
}

export function fileVersion(file: { type: string; mode?: number; sha256?: string; target?: string; original?: string }) {
  return file.type === "file" ? [file.mode! & 0o111 ? 1 : 0, file.sha256].join(":") :
    file.type === "link" ? "link:" + (file.original ?? file.target) : "missing";
}

/**
 * An identifier of how these files of a tree are now, for the files a
 * conversation used: it changes when one of them does and at no other time. What
 * is not shared counts as absent, so nothing can be learnt of it from this.
 * Null when there are no files to speak of.
 */
export function relatedVersion(
  actor: Actor, tree: string, paths: string[], comparison?: { before: Map<string, string>; changed: string[] },
): Promise<string | null> {
  return guarded(async () => {
    const view = await treeView(actor, tree);
    return reading(view.root, async () => {
      const found = await survey(view);
      const shared = new Map(found.entries.map((entry) => [entry.path, entry]));
      const states: unknown[] = [];
      const absent = comparison ? paths.filter(path => !shared.has(path)) : [];
      const excluded = new Set([...found.excluded.keys()].map(folded));
      const ruled = await ruledOut(view.storage, found.rules, absent.flatMap(path =>
        parents(path).map(at => ({ path: at, folder: at !== path }))));
      const { ignored, unknown } = await gitIgnores(view, found, absent.filter(path => !view.grants.has(path)));
      for (const path of [...new Set(paths)].sort()) {
        const entry = shared.get(path);
        if (entry?.type === "file") {
          const sha256 = await copySeen(view, entry, []);
          const mode = Number(entry.stamp.mode);
          if (comparison?.before.get(path) === fileVersion({ type: "file", mode, sha256 })) continue;
          states.push([path, "file", mode & 0o111 ? 1 : 0, sha256]);
        } else if (entry?.type === "link") {
          if (comparison?.before.get(path) === fileVersion(entry)) continue;
          states.push([path, entry.target]);
        } else {
          // Only name deletions that would still be shared under the current rules.
          if (comparison && (comparison.before.get(path) === "missing" || isProtected(path) ||
              ignored.has(path) || unknown.has(path) ||
              parents(path).some(at => excluded.has(folded(at)) || ruled.has(at) || shared.get(at)?.type === "link"))) {
            continue;
          }
          states.push([path, null]);
        }
        comparison?.changed.push(path);
      }
      stillCurrent(actor, view);
      return states.length ? createHash("sha256").update(JSON.stringify([tree, states])).digest("hex") : null;
    });
  });
}
