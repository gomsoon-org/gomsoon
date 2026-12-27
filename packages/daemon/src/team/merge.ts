/**
 * A finished run's changes against the project as it is now: what the run
 * started from, what is there and what it left. The answer is one decision for
 * all of them, and for a clear one a plan of exactly what has to be there and
 * what to put. Nothing here writes to a project.
 *
 * A plan and the content it names are kept beside the run's copies, for the
 * host alone. It is good only for the moment it was made: whatever applies it
 * compares again right before, and checks every expected state as it writes.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { TeamPathSchema, type Actor } from "@gomsoon/protocol";
import { guarded, isProtected, openSeen, reading, sameStamp, stillCurrent, treeView } from "./files.js";
import type { ResultLink } from "./guest-files.js";
import { git, type SharedEntry } from "./ignore.js";
import { save, TeamError, transact, type HeldReason, type TeamState } from "./journal.js";
import { lapsed } from "./roster.js";
import {
  folded, judge, parents, readSnapshot, type FileChange, type Produced, type Review, type Snapshot,
} from "./snapshot.js";

export type PathStatus = "clean" | "conflict" | "forbidden";

/** All of a run's changes go in together, or none of them does. */
export const batchStatus = (paths: PathStatus[]): "apply" | "hold" =>
  paths.every((path) => path === "clean") ? "apply" : "hold";

export interface ChangeSet {
  runId: string;
  tree: string;
  paths: string[];
  status: "apply" | "hold";
}

/** What has to be at a path, by that exact name, for a plan to still hold. */
export type LiveState =
  | { type: "missing" }
  /** `mode` is the permission bits, `sha256` of the bytes. */
  | { type: "file"; mode: number; sha256: string }
  /** `original` is what the link says on the host. */
  | { type: "link"; original: string };

/** The content of a written file is at `contentPath` under its hash. */
export type Write = { type: "delete" } | { type: "file"; mode: number; sha256: string };

/** `write` is null where the project already is as the run left it. */
export interface PlannedPath {
  path: string;
  expect: LiveState;
  write: Write | null;
}

interface PlanOf {
  version: 1;
  run: string;
  share: string;
  tree: string;
  /** Which folder the tree has to be. */
  dev: string;
  ino: string;
  /** The version of the owner's file grants it was judged under. */
  policy: number;
  /** Everything the run changed. */
  files: FileChange[];
}

export type ReadyPlan = PlanOf & { status: "apply"; reason: null; conflicts: []; paths: PlannedPath[] };
export type HeldPlan = PlanOf & { status: "hold"; reason: HeldReason; conflicts: string[]; paths: [] };
export type PublicationPlan = ReadyPlan | HeldPlan;

const chunk = 64 * 1024;

/** Where the content of a planned write is kept. */
export const contentPath = (base: Snapshot, sha256: string) => join(base.root, "..", "plan", sha256);

/** The links the guest reported when the run's work was collected. */
export const resultLinks = async (base: Snapshot): Promise<ResultLink[]> =>
  JSON.parse(await readFile(join(base.root, "..", "links.json"), "utf8")) as ResultLink[];

export async function compare(runId: string, base: Snapshot, result: Snapshot): Promise<ChangeSet> {
  const plan = await planPublication(runId, base, result);
  return { runId, tree: plan.tree, paths: plan.files.map((file) => file.path), status: plan.status };
}

/** The share's own record of the run that `base` was made for. */
function recorded(state: Readonly<TeamState>, runId: string, base: Snapshot) {
  const run = state.runs?.find((found) => found.id === runId);
  const publication = state.publications.find((found) => found.run === runId);
  if (!run?.collected || run.snapshot?.id !== base.id || publication?.state === "discarded") {
    throw new TeamError("not_found");
  }
  return { run, publication };
}

/**
 * `compare` with the whole plan, which is also kept. `asked` is the member who
 * asked for a held result again, and on whose access it then depends. `taken`
 * says that the caller is already writing the tree and nobody else can be.
 */
export function planPublication(
  runId: string, base: Snapshot, result: Snapshot, asked?: Actor, taken = false,
): Promise<PublicationPlan> {
  return guarded(async () => {
    // The share comes from the host's record of the copies, never from the caller.
    const { home, record } = await readSnapshot(base);
    if (result.id !== base.id || result.tree !== base.tree || record.tree !== base.tree ||
        result.root !== join(home, "result")) {
      throw new TeamError("not_found");
    }
    const seen = await transact(record.share, (state) => {
      const { run, publication } = recorded(state, runId, base);
      const owner = state.members.find((member) => member.role === "owner")!;
      const authority = asked ? { member: asked.member, epoch: asked.epoch } : publication?.by ?? run;
      // Without being asked again, only a result that nothing holds goes on.
      const waits: HeldReason | null = lapsed(state, authority) ? "requester_removed"
        : asked || publication?.state === "ready" ? null
        : run.held ?? (run.state === "completed" ? null : "interrupted");
      return {
        waits,
        host: { share: state.share, member: owner.id, role: owner.role, epoch: owner.epoch } satisfies Actor,
      };
    });
    const view = await treeView(seen.host, record.tree);
    const links = await resultLinks(base);
    const work = async (): Promise<PublicationPlan> => {
      const review = await judge(record, view, seen.host, result.root, links);
      const about: PlanOf = {
        version: 1, run: runId, share: record.share, tree: record.tree, dev: record.dev, ino: record.ino,
        policy: review.view.policy, files: review.files,
      };
      const held = (reason: HeldReason, conflicts: string[] = []): HeldPlan =>
        ({ ...about, status: "hold", reason, conflicts, paths: [] });
      const plan = seen.waits ? held(seen.waits)
        : await inFolder(home, "merge-", (scratch) => weigh(home, scratch, review, about, held));
      stillCurrent(seen.host, review.view);
      return plan;
    };
    const plan = await (taken ? work() : reading(view.root, work));
    await save(join(home, "plan.json"), JSON.stringify(plan));
    return plan;
  });
}

/** `alias`: not there by this name, but by one a Mac volume takes to be the same. */
type Live = LiveState | { type: "alias"; path: string } | { type: "other" };
type File = { mode: number; sha256: string };
/** Opens the bytes to keep for a write: a file of a side, or what a merge made. */
type Source = () => Promise<FileHandle>;

interface Weighed {
  status: PathStatus;
  /** Why a forbidden path is. */
  reason?: "excluded" | "unsupported";
  planned?: PlannedPath;
  content?: Source;
}

const executable = (mode: number) => (mode & 0o111) !== 0;
const same = (live: File, was: File) => live.sha256 === was.sha256 && executable(live.mode) === executable(was.mode);
/** The mode of a file that stays, with only the execute bits taken from elsewhere. */
const withExecute = (mode: number, execute: boolean) =>
  execute === executable(mode) ? mode : execute ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;

/** Hands on a whole file through one handle, a piece at a time. */
async function pieces(handle: FileHandle, each: (piece: Buffer) => unknown) {
  for (let at = 0, buffer = Buffer.alloc(chunk); ;) {
    const { bytesRead } = await handle.read(buffer, 0, chunk, at);
    if (!bytesRead) return;
    at += bytesRead;
    await each(buffer.subarray(0, bytesRead));
  }
}

/**
 * The hash of a whole file, and whether all of it is text: UTF-8 with no zero
 * byte. Git itself looks only at how a file starts.
 */
export async function read(handle: FileHandle) {
  const hash = createHash("sha256");
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let text = true;
  /** A character may lie across two pieces; the last call takes no piece. */
  const decodes = (piece?: Buffer) => {
    try {
      utf8.decode(piece, { stream: !!piece });
      return true;
    } catch {
      return false;
    }
  };
  await pieces(handle, (piece) => {
    hash.update(piece);
    text &&= !piece.includes(0) && decodes(piece);
  });
  return { sha256: hash.digest("hex"), text: text && decodes() };
}

async function using<T>(source: Source, work: (handle: FileHandle) => Promise<T>) {
  const handle = await source();
  try {
    return await work(handle);
  } finally {
    await handle.close();
  }
}

export const own = (path: string): Source => () => open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

/**
 * Copies content into a new file, refusing any bytes but those of this hash.
 * `made` is told as soon as the file is there.
 */
export async function copyTo(file: string, sha256: string, content: Source, made?: () => Promise<void>) {
  const to = await open(file, "wx", 0o600);
  try {
    await made?.();
    const hash = createHash("sha256");
    await using(content, (from) => pieces(from, async (piece) => {
      hash.update(piece);
      await to.writeFile(piece);
    }));
    if (hash.digest("hex") !== sha256) throw new TeamError("stale");
    await to.sync();
  } finally {
    await to.close();
  }
}

/** Does work in a folder of its own, which is gone afterwards. */
async function inFolder<T>(parent: string, prefix: string, work: (folder: string) => Promise<T>) {
  const folder = await mkdtemp(join(parent, prefix));
  try {
    return await work(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

interface Side {
  sha256: string;
  content: Source;
}

/**
 * Git's three-way merge of one text file, made on private copies that stay
 * under `scratch`. Nothing when the edits meet. Git is given fixed names and no
 * repository, so no setting or attribute of one has a say.
 */
async function mergeText(scratch: string, now: Side, was: Side, made: Side): Promise<Side | undefined> {
  const folder = await mkdtemp(join(scratch, "file-"));
  for (const [name, side] of [["now", now], ["was", was], ["made", made]] as const) {
    await copyTo(join(folder, name), side.sha256, side.content);
  }
  const merged = await git(folder, ["merge-file", "-q", "now", "was", "made"], undefined, {
    GIT_DIR: join(folder, "none"),
  });
  if (merged.exitCode !== 0) return undefined;
  const content = own(join(folder, "now"));
  return { sha256: (await using(content, read)).sha256, content };
}

/**
 * Of new files' names, those a volume that ignores case or unicode form cannot
 * keep beside each other: one name spelled two ways at any depth, or used for a
 * file and a folder.
 */
export function clashingNames(paths: string[]): Set<string> {
  const uses = new Map<string, { as: Set<string>; by: string[] }>();
  for (const path of paths) {
    for (const name of parents(path)) {
      const use = uses.get(folded(name)) ?? { as: new Set<string>(), by: [] };
      use.as.add(JSON.stringify([name, name === path]));
      use.by.push(path);
      uses.set(folded(name), use);
    }
  }
  return new Set([...uses.values()].flatMap((use) => (use.as.size > 1 ? use.by : [])));
}

/** What is at each path of the tree, looked at once for a whole run. */
function lookAt({ view, current }: Review) {
  const entries = new Map<string, SharedEntry>(current.entries.map((entry) => [entry.path, entry]));
  const names = new Map([...entries.keys(), ...current.excluded.keys()].map((path) => [folded(path), path]));
  /** The other spelling of a name that is there, when this one is not. */
  const aliasOf = (path: string) =>
    entries.has(path) || current.excluded.has(path) ? undefined : names.get(folded(path));
  const opened = (entry: SharedEntry & { type: "file" }) => () => openSeen(view.root, entry.path, entry.stamp);

  async function state(path: string): Promise<{ live: Live; source?: Source; text?: boolean }> {
    const entry = entries.get(path);
    if (entry?.type === "link") return { live: { type: "link", original: entry.original } };
    if (entry?.type === "file") {
      const source = opened(entry);
      const found = await using(source, async (handle) => {
        const content = await read(handle);
        if (!sameStamp(await handle.stat({ bigint: true }), entry.stamp)) throw new TeamError("stale");
        return content;
      });
      const mode = Number(entry.stamp.mode) & 0o777;
      return { live: { type: "file", mode, sha256: found.sha256 }, source, text: found.text };
    }
    const alias = aliasOf(path);
    if (alias !== undefined) return { live: { type: "alias", path: alias } };
    const there = await lstat(join(view.root, path)).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") return true;
      return false;
    });
    return { live: { type: there ? "other" : "missing" } };
  }

  return { state, aliased: (path: string) => aliasOf(path) !== undefined };
}

/** One changed path: what becomes of it beside what is there now. */
async function weighPath(
  home: string, scratch: string, review: Review, look: ReturnType<typeof lookAt>, path: string,
): Promise<Weighed> {
  const forbidden = (reason: "excluded" | "unsupported"): Weighed => ({ status: "forbidden", reason });
  if (review.barred.has(path)) return forbidden("excluded");
  if (review.unfit.has(path)) return forbidden("unsupported");
  const was = review.record.entries.find((entry) => entry.path === path);
  const made: Produced | undefined = review.made.get(path);
  const left = made?.type === "file"
    ? { mode: made.mode & 0o777, sha256: (await using(own(made.full), read)).sha256 }
    : undefined;
  const rulesFile = review.rules.has(path);
  // What is not shared is never compared, so that no guess at it is confirmed.
  if (rulesFile && isProtected(path)) return forbidden("excluded");
  const { live, source, text } = await look.state(path);

  const clean = (expect: LiveState, change: Write | null = null, content?: Source): Weighed =>
    ({ status: "clean", planned: { path, expect, write: change }, content });
  const conflict: Weighed = { status: "conflict" };
  /** Already as the run left it, so there is nothing to write. */
  const inPlace = !left ? live.type === "missing" : live.type === "file" && same(live, left);
  if (inPlace) return clean(live.type === "file" ? live : { type: "missing" });
  // A change of rules can widen what is shared, so only the host itself makes one.
  if (rulesFile) return forbidden("excluded");
  if (live.type === "alias") {
    if (left) return forbidden("unsupported");
    // Gone by this name is a deletion already made only where the run renamed it so itself.
    return review.made.has(live.path) ? clean({ type: "missing" }) : conflict;
  }
  if (!left) {
    const untouched = was?.type === "link"
      ? live.type === "link" && live.original === was.original
      : was?.type === "file" && live.type === "file" && same(live, was);
    return untouched ? clean(live as LiveState, { type: "delete" }) : conflict;
  }
  if (live.type === "link") return conflict;
  if (live.type === "other") {
    // A run that turns a file into a folder, or back, is not something to apply.
    const reshaped = review.record.entries.some((entry) => entry.path.startsWith(path + "/")) ||
      parents(path).slice(0, -1).some((at) => review.record.entries.some((entry) => entry.path === at));
    return reshaped ? forbidden("unsupported") : conflict;
  }
  const from = own((made as Produced & { type: "file" }).full);
  if (live.type === "missing") {
    if (was) return conflict;
    const mode = executable(left.mode) ? 0o755 : 0o644;
    return clean(live, { type: "file", mode, sha256: left.sha256 }, from);
  }
  if (was?.type !== "file") return conflict;
  const mode = withExecute(live.mode, executable(left.mode) === executable(was.mode)
    ? executable(live.mode) : executable(left.mode));
  const write = (sha256: string, content: Source) => sha256 === live.sha256 && mode === live.mode
    ? clean(live) : clean(live, { type: "file", mode, sha256 }, content);
  if (live.sha256 === left.sha256 || left.sha256 === was.sha256) return write(live.sha256, source!);
  if (live.sha256 === was.sha256) return write(left.sha256, from);

  const base = own(join(home, "base", path));
  const before = await using(base, read);
  if (!text || !before.text || !(await using(from, read)).text) return conflict;
  const merged = await mergeText(
    scratch, { sha256: live.sha256, content: source! }, { sha256: before.sha256, content: base },
    { sha256: left.sha256, content: from },
  );
  return merged ? write(merged.sha256, merged.content) : conflict;
}

/** Copies content into the plan's folder under its hash, refusing any other bytes. */
async function keep(folder: string, sha256: string, content: Source) {
  const file = join(folder, sha256);
  const part = `${file}.${randomUUID()}.part`;
  try {
    await copyTo(part, sha256, content);
    await rename(part, file);
  } finally {
    await rm(part, { force: true });
  }
}

async function weigh(
  home: string, scratch: string, review: Review, about: PlanOf,
  held: (reason: HeldReason, conflicts?: string[]) => HeldPlan,
): Promise<PublicationPlan> {
  const look = lookAt(review);
  const weighed = new Map<string, Weighed>();
  for (const { path } of review.files) {
    // A path that cannot be read as it was seen holds the whole run.
    weighed.set(path, TeamPathSchema.safeParse(path).success
      ? await weighPath(home, scratch, review, look, path).catch((error: unknown): Weighed => {
          console.error("A shared run's change could not be compared:", error);
          return { status: "forbidden", reason: "unsupported" };
        })
      : { status: "forbidden", reason: "unsupported" });
  }
  // New names that meet each other, or a folder spelled another way than the one there.
  const writes = [...weighed].flatMap(([path, { planned }]) =>
    planned?.write?.type === "file" ? [{ path, added: planned.expect.type === "missing" }] : []);
  const clashing = clashingNames(writes.filter((write) => write.added).map((write) => write.path));
  for (const { path } of writes) {
    if (clashing.has(path) || parents(path).some(look.aliased)) {
      weighed.set(path, { status: "forbidden", reason: "unsupported" });
    }
  }

  const found = [...weighed.values()];
  const conflicts = [...weighed].flatMap(([path, item]) => (item.status === "conflict" ? [path] : []));
  const statuses: PathStatus[] = found.map((item) => item.status);
  // Something that is no file of the tree holds the run, whatever its files are.
  if (review.strange) statuses.push("forbidden");
  if (batchStatus(statuses) === "hold") {
    const reason: HeldReason = found.some((item) => item.reason === "excluded") ? "excluded"
      : review.strange || found.some((item) => item.reason) ? "unsupported" : "conflict";
    return held(reason, conflicts);
  }

  const folder = join(home, "plan");
  // Not recursive: copies discarded meanwhile are not to be made again.
  await mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  for (const { planned, content } of found) {
    if (planned?.write?.type === "file") await keep(folder, planned.write.sha256, content!);
  }
  return { ...about, status: "apply", reason: null, conflicts: [], paths: found.map((item) => item.planned!) };
}
