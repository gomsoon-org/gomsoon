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
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { TeamPathSchema, type Actor } from "@gomsoon/protocol";
import { guarded, isProtected, openSeen, sameStamp, stillCurrent } from "./files.js";
import type { ResultLink } from "./guest-files.js";
import { git, type SharedEntry } from "./ignore.js";
import { save, TeamError, transact, type HeldReason, type TeamState } from "./journal.js";
import { lapsed } from "./roster.js";
import {
  folded, parents, readSnapshot, reviewChanges, type FileChange, type Produced, type Review, type Snapshot,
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

/** Text above this is not merged, which holds the run. */
const mergeLimit = 4 * 1024 * 1024;
const chunk = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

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
 * asked for a held result again, and on whose access it then depends.
 */
export function planPublication(
  runId: string, base: Snapshot, result: Snapshot, asked?: Actor,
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
    const review = await reviewChanges(seen.host, base, result.root, await resultLinks(base));
    const about: PlanOf = {
      version: 1, run: runId, share: record.share, tree: record.tree, dev: record.dev, ino: record.ino,
      policy: review.view.policy, files: review.files,
    };
    const held = (reason: HeldReason, conflicts: string[] = []): HeldPlan =>
      ({ ...about, status: "hold", reason, conflicts, paths: [] });
    const plan = seen.waits ? held(seen.waits) : await weigh(home, result.root, review, about, held);
    stillCurrent(seen.host, review.view);
    await save(join(home, "plan.json"), JSON.stringify(plan));
    return plan;
  });
}

/** `alias`: not there by this name, but by one a Mac volume takes to be the same. */
type Live = LiveState | { type: "alias"; path: string } | { type: "other" };
type File = { mode: number; sha256: string };
/** The bytes to keep for a write: a file to copy, or what a merge made. */
type Source = { open(): Promise<FileHandle> } | Buffer;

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

/** Reads a whole file through one handle, keeping the bytes only while they are few. */
async function read(handle: FileHandle) {
  const hash = createHash("sha256");
  const parts: Buffer[] = [];
  let size = 0;
  for (const buffer = Buffer.alloc(chunk); ;) {
    const { bytesRead } = await handle.read(buffer, 0, chunk, size);
    if (!bytesRead) break;
    hash.update(buffer.subarray(0, bytesRead));
    if ((size += bytesRead) <= mergeLimit) parts.push(Buffer.from(buffer.subarray(0, bytesRead)));
  }
  return { sha256: hash.digest("hex"), bytes: size <= mergeLimit ? Buffer.concat(parts) : undefined };
}

async function using<T>(source: () => Promise<FileHandle>, work: (handle: FileHandle) => Promise<T>) {
  const handle = await source();
  try {
    return await work(handle);
  } finally {
    await handle.close();
  }
}

const own = (path: string) => () => open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

const isText = (bytes: Buffer | undefined): bytes is Buffer => {
  if (!bytes || bytes.includes(0)) return false;
  try {
    utf8.decode(bytes);
    return true;
  } catch {
    return false;
  }
};

/** Git's three-way merge of one text file, or nothing when the edits meet. */
async function mergeText(home: string, now: Buffer, was: Buffer, made: Buffer): Promise<Buffer | undefined> {
  const folder = await mkdtemp(join(home, "merge-"));
  try {
    for (const [name, bytes] of [["now", now], ["was", was], ["made", made]] as const) {
      await writeFile(join(folder, name), bytes);
    }
    const merged = await git(folder, ["merge-file", "-p", "-q", "now", "was", "made"]);
    return merged.exitCode === 0 ? Buffer.from(merged.stdout, "utf8") : undefined;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** What is at each path of the tree, looked at once for a whole run. */
function lookAt({ view, current }: Review) {
  const entries = new Map<string, SharedEntry>(current.entries.map((entry) => [entry.path, entry]));
  const names = new Map([...entries.keys(), ...current.excluded.keys()].map((path) => [folded(path), path]));
  /** The other spelling of a name that is there, when this one is not. */
  const aliasOf = (path: string) =>
    entries.has(path) || current.excluded.has(path) ? undefined : names.get(folded(path));
  const opened = (entry: SharedEntry & { type: "file" }) => () => openSeen(view.root, entry.path, entry.stamp);

  async function state(path: string): Promise<{ live: Live; source?: () => Promise<FileHandle>; bytes?: Buffer }> {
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
      return { live: { type: "file", mode, sha256: found.sha256 }, source, bytes: found.bytes };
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
  home: string, result: string, review: Review, look: ReturnType<typeof lookAt>, path: string,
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
  const { live, source, bytes } = await look.state(path);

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
    return clean(live, { type: "file", mode, sha256: left.sha256 }, { open: from });
  }
  if (was?.type !== "file") return conflict;
  const mode = withExecute(live.mode, executable(left.mode) === executable(was.mode)
    ? executable(live.mode) : executable(left.mode));
  const write = (sha256: string, content: Source) => sha256 === live.sha256 && mode === live.mode
    ? clean(live) : clean(live, { type: "file", mode, sha256 }, content);
  if (live.sha256 === left.sha256 || left.sha256 === was.sha256) return write(live.sha256, { open: source! });
  if (live.sha256 === was.sha256) return write(left.sha256, { open: from });

  const before = await using(own(join(home, "base", path)), read);
  const after = await using(from, read);
  if (!isText(bytes) || !isText(before.bytes) || !isText(after.bytes)) return conflict;
  const merged = await mergeText(home, bytes, before.bytes, after.bytes);
  if (!merged) return conflict;
  return write(createHash("sha256").update(merged).digest("hex"), merged);
}

/** Copies content into the plan's folder under its hash, refusing any other bytes. */
async function keep(folder: string, sha256: string, content: Source) {
  const file = join(folder, sha256);
  if (Buffer.isBuffer(content)) return save(file, content);
  const part = `${file}.${randomUUID()}.part`;
  try {
    const to = await open(part, "wx", 0o600);
    try {
      const hash = createHash("sha256");
      await using(content.open, async (from) => {
        for (const buffer = Buffer.alloc(chunk), at = { byte: 0 }; ;) {
          const { bytesRead } = await from.read(buffer, 0, chunk, at.byte);
          if (!bytesRead) break;
          at.byte += bytesRead;
          hash.update(buffer.subarray(0, bytesRead));
          await to.writeFile(buffer.subarray(0, bytesRead));
        }
      });
      if (hash.digest("hex") !== sha256) throw new TeamError("stale");
      await to.sync();
    } finally {
      await to.close();
    }
    await rename(part, file);
  } finally {
    await rm(part, { force: true });
  }
}

async function weigh(
  home: string, result: string, review: Review, about: PlanOf,
  held: (reason: HeldReason, conflicts?: string[]) => HeldPlan,
): Promise<PublicationPlan> {
  const look = lookAt(review);
  const weighed = new Map<string, Weighed>();
  for (const { path } of review.files) {
    // A path that cannot be read as it was seen holds the whole run.
    weighed.set(path, TeamPathSchema.safeParse(path).success
      ? await weighPath(home, result, review, look, path).catch((error: unknown): Weighed => {
          console.error("A shared run's change could not be compared:", error);
          return { status: "forbidden", reason: "unsupported" };
        })
      : { status: "forbidden", reason: "unsupported" });
  }
  // Two writes that a Mac volume takes for one name, or a folder spelled another way.
  const written = new Set<string>();
  for (const [path, item] of weighed) {
    if (item.planned?.write?.type !== "file") continue;
    if (written.has(folded(path)) || parents(path).some(look.aliased)) {
      weighed.set(path, { status: "forbidden", reason: "unsupported" });
    }
    written.add(folded(path));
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
