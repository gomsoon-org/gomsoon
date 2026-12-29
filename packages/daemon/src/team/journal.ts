/**
 * The host's record of each shared project: who may access it and in what order
 * things were decided. The daemon that holds the home folder is the only
 * writer, and all reads and writes of one share take turns. Nothing is reported
 * done before it is on disk.
 *
 * A write first puts a pending record beside the old one: the old state without
 * whatever is being taken away. While it is there unmarked, a restart comes back
 * to it. A write counts once the new record is synced and then a mark, appended
 * to the pending record, is synced too. That record's name is on disk by then,
 * so no later step matters and removing it is only tidying.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants, statSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, unlink, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  TeamIdSchema, type Actor, type ProviderId, type Invite, type PermissionMode, type TeamEvent,
  type TeamRequest, type TeamResponse,
} from "@gomsoon/protocol";
import type { Entry as HistoryEntry } from "./history.js";

export type TeamErrorCode = Extract<TeamResponse, { type: "error" }>["body"]["code"];

/** Its message is the code alone, so that no path or name can leave with it. */
export class TeamError extends Error {
  constructor(readonly code: TeamErrorCode, options?: ErrorOptions) {
    super(code, options);
  }
}

/**
 * A change that was not saved as asked. What it took away stays taken away
 * while this daemon runs, and the save is retried.
 */
export class TeamSaveError extends TeamError {
  /**
   * @param outcome "failed": a restart will find nothing this change granted.
   *   "indeterminate": the disk would not say whether this write, or an earlier
   *   one that it may repeat, counts, and a restart may find that change.
   * @param survivesRestart Whether a restart now is sure to keep out everyone
   *   who is kept out now.
   */
  constructor(
    readonly outcome: "failed" | "indeterminate",
    readonly survivesRestart: boolean,
    options?: ErrorOptions,
  ) {
    super("failed", options);
  }
}

export interface TeamMember {
  id: string;
  name: string;
  role: Actor["role"];
  /** The authenticated device this membership belongs to. */
  device: string;
  /** Rises whenever access is taken away. */
  epoch: number;
  state: "active" | "left" | "removed";
  /** Something of this member's may still be running or signed in. */
  cleanup: boolean;
  /**
   * Whether the owner lets this member use the host's AI. Denied when missing.
   * The owner needs no such permission and has none recorded.
   */
  aiAccess?: boolean;
  /** Rises whenever that permission is taken away, so that an earlier grant still under way is not made. */
  aiEpoch?: number;
  /**
   * What this member's computer names to be answered when it returns: random,
   * new with each membership, and none for the owner. That computer and the
   * setup server learn it; history and team responses never carry it.
   */
  returnLabel?: string;
}

export interface TeamInvite extends Invite {
  id: string;
  /** SHA-256 of the link's secret. The secret itself is not kept. */
  secretHash: string;
  /** What the claimant called themselves, and the number both sides compare. */
  name?: string;
  code?: string;
  /** The member this invite became. */
  member?: string;
}

export type RunState = "queued" | "running" | "limited" | "completed" | "failed" | "cancelled" | "interrupted";
export type HeldReason = Extract<Extract<TeamEvent, { type: "file" }>["body"], { state: "held" }>["reason"];

/** One execution of one request, as far as it has to be known after a restart. */
export interface TeamRun {
  /** Grant under which this job was accepted. */
  aiEpoch?: number;
  id: string;
  /** The request that asked for it, which its history events name. */
  request: string;
  member: string;
  epoch: number;
  tree: string;
  chat: string;
  /** Set on the run that starts its chat. */
  title?: string;
  provider: ProviderId;
  /** What was asked, kept so that only its author's explicit retry can ask it again. */
  prompt: string;
  attachments?: string[];
  /** Chosen for this run alone. */
  mode: PermissionMode;
  /** The model and reasoning effort asked for; the provider's defaults when missing. */
  model?: string;
  reasoningEffort?: string;
  /** The durable prefix of this run's private reads. Older records kept them inline. */
  readIndex?: ReadIndex;
  used?: [path: string, version: string, command?: string][];
  applied?: [string, string][];
  /** The question its author has not answered yet. */
  permission?: string;
  state: RunState;
  /** Asked for before the run had ended. */
  stop?: "cancel" | "archive";
  retryOf?: string;
  retriedAs?: string;
  /** Why it did not complete. Only its author is to be told more than the history says. */
  failure?: TeamErrorCode | "usage_limit";
  /** The host's own copies for this run; its result folder is beside them. */
  snapshot?: { id: string; root: string; tree: string };
  /** Whether everything the VM held is in the result folder. */
  collected?: boolean;
  /** Why its changes must not be applied, or null when nothing rules that out yet. */
  held?: HeldReason | null;
  /** Whether there may be changes at all. */
  changed?: boolean;
  /** Whether the history has been told how it ended. */
  reported?: boolean;
}

/** What the history still has to be told of a decision that is already saved. */
export interface Untold {
  request: string;
  /** The last event the history held before the decision: a later copy of it means it was told. */
  after: number;
  /** Written together or not at all. */
  entries: HistoryEntry[];
}

/**
 * What was last decided about a finished run's changes after it ended. None for
 * a run means nothing was: its own `held` says whether they wait to be applied.
 */
export interface Publication {
  run: string;
  /** `ready` was asked for again and found clear; `applied` is for whatever applies it. */
  state: "held" | "ready" | "discarded" | "applied";
  /** The version a member has to name to act on it. */
  revision: number;
  /** Paths in conflict at this revision. They still need filtering before disclosure. */
  conflicts?: string[];
  /** On whose word it is ready, when someone asked for it again. */
  by?: { member: string; epoch: number };
}

/**
 * How far one run's changes are on their way into their tree. `prepared`: what
 * will be written and what was there is kept, and nothing is written yet.
 * `writing`: decided, and the tree may hold a part of it. `blocked`: it holds a
 * part that cannot be completed or taken back without writing over a change
 * made elsewhere. `done`: all of it is there and only the copies are left.
 */
export type ApplicationPhase = "prepared" | "writing" | "done" | "blocked";

export interface Application {
  run: string;
  tree: string;
  /** The tree's real folder, by which reading it is refused. Never leaves the host. */
  root: string;
  /** Which folder that was: another one put at its path holds nothing of this. */
  folder: string;
  phase: ApplicationPhase;
  /** What was written is being taken back. */
  undo?: boolean;
}

export interface TeamState {
  /** Survives withdrawal and re-enrollment. */
  everGrantedAI?: boolean;
  version: 1;
  share: string;
  project: string;
  ended: boolean;
  members: TeamMember[];
  invites: TeamInvite[];
  /** What the host already answered, so that a repeated request is not run twice. */
  requests: { member: string; request: string; result: unknown }[];
  runs?: TeamRun[];
  untold?: Untold[];
  /** Runs in the order their results are taken: as they finished, one asked for again at the end. */
  completed: string[];
  publications: Publication[];
  /** Changes going into a tree now, at most one for each tree. */
  applications?: Application[];
  /**
   * Ignored files the owner let through one by one, by tree. `policy` is the
   * version of this list, which a change to it has to name.
   */
  fileGrants?: { policy: number; grants: { tree: string; path: string }[] };
}

interface Entry {
  state: TeamState;
  /** The last write failed, so the disk may not match `state`. */
  unsaved: boolean;
  /** A restart could give back access that `state` no longer has. */
  exposed: boolean;
  /** A restart could find a grant that was not reported as saved. */
  doubt: boolean;
}

interface Journal {
  folder: string;
  entries: Map<string, Entry>;
  queues: Map<string, Promise<unknown>>;
  /** Shares whose unsaved record is being tried again. */
  retries: Map<string, NodeJS.Timeout>;
}

let journal: Journal | undefined;
/** Set while the last one finishes its writes. */
let closing: Promise<void> | undefined;
/**
 * What a close could not save, by file. Every later close tries it again.
 * Reopening starts from it, less whatever the disk has taken away since, so no
 * grant of the disk's comes back.
 */
const unwritten = new Map<string, Entry>();

/**
 * Sets where the records are: the daemon's home folder, else GOMSOON_HOME, else
 * the default. Nothing else in the team modules works before this.
 */
export function openTeam(homeDir?: string): void {
  const home = homeDir ?? process.env["GOMSOON_HOME"] ?? join(homedir(), ".gomsoon");
  const folder = join(home, "team");
  if (closing) throw new Error("The team folder is still closing");
  if (journal && journal.folder !== folder) throw new Error("Another team folder is already open");
  if (!journal) refuseAliases(folder);
  journal ??= { folder, entries: new Map(), queues: new Map(), retries: new Map() };
}

/**
 * Unsaved records are kept and written back by path. Through another path to
 * their folder they would be missed, and would later undo what was saved since.
 * Another folder is safe only while theirs is still there to tell them apart.
 */
function refuseAliases(folder: string) {
  for (const file of unwritten.keys()) {
    const held = dirname(file);
    if (held === folder) continue;
    const kept = identity(held);
    if (!kept || kept === identity(folder)) throw new Error("Unsaved team records belong to another path");
  }
}

/** Which folder this really is, by whatever path, or nothing when there is none. */
function identity(path: string) {
  const found = statSync(path, { bigint: true, throwIfNoEntry: false });
  return found && `${found.dev}:${found.ino}`;
}

/**
 * Refuses everything from the call on, then waits for the writes already
 * accepted and tries once more to save what was not. Rejects while anything
 * stays unsaved, however often it is called.
 */
export function closeJournal(): Promise<void> {
  if (closing) return closing;
  const open = journal;
  if (!open && !unwritten.size) return Promise.resolve();
  journal = undefined;
  for (const timer of open?.retries.values() ?? []) clearTimeout(timer);
  closing = (async () => {
    if (open) {
      await Promise.all(open.queues.values());
      for (const [share, entry] of open.entries) {
        if (entry.unsaved) unwritten.set(recordOf(open, share), entry);
      }
    }
    for (const [file, entry] of unwritten) {
      const text = JSON.stringify(entry.state);
      await commit(file, text, text, covering(entry)).then(() => unwritten.delete(file), () => {});
    }
    if (unwritten.size) throw stillUnsaved([...unwritten.values()]);
  })().finally(() => { closing = undefined; });
  return closing;
}

/** For a save of what `entry` holds: once on disk, a restart takes nothing back. */
const covering = (entry: Entry) => () => { entry.exposed = entry.doubt = false; };

function stillUnsaved(entries: Entry[], cause?: unknown) {
  const doubt = entries.some((entry) => entry.doubt);
  const exposed = entries.some((entry) => entry.exposed);
  return new TeamSaveError(doubt ? "indeterminate" : "failed", !doubt && !exposed, { cause });
}

/** What one share's access stands at right now, for checks that must not wait. */
export function committed(share: string): Readonly<TeamState> | undefined {
  return journal?.entries.get(share)?.state;
}

/** The shares read or written since the folder was opened. */
export function openShares(): Readonly<TeamState>[] {
  return [...journal?.entries.values() ?? []].map((entry) => entry.state);
}

/** Every share that has a record on disk. */
export async function recordedShares(): Promise<string[]> {
  if (!journal) throw new TeamError("unavailable");
  const names = await readdir(journal.folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw new TeamError("failed", { cause: error });
  });
  // A commit taken back can leave a share with its pending record alone.
  return [...new Set(names.flatMap((name) => /^([^.]+)\.(?:json|pending)$/.exec(name)?.[1] ?? []))];
}

const recordOf = (open: Journal, share: string) => join(open.folder, share + ".json");
const pendingOf = (file: string) => file.replace(/json$/, "pending");

function serial<T>(share: string, job: (open: Journal, file: string) => Promise<T>): Promise<T> {
  const current = journal;
  if (!current) return Promise.reject(new TeamError("unavailable"));
  // The share ID names a file.
  if (!TeamIdSchema.safeParse(share).success) return Promise.reject(new TeamError("not_found"));
  // Two spellings of one name can be the same file.
  const key = share.toLowerCase();
  const result = (current.queues.get(key) ?? Promise.resolve())
    .then(() => job(current, recordOf(current, share)));
  current.queues.set(key, result.catch(() => {}));
  return result;
}

async function syncFolder(path: string) {
  const folder = await open(path, "r");
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

export type ReadGroup = [call: string, files: [path: string, version: string][]];
interface ReadIndex { bytes: number; digest: string }

// One writer per run. A crash can leave a tail beyond the journal's committed
// prefix, but cannot invalidate a prefix a concurrent reader is still using.
const maxReadBytes = 128 * 1024 * 1024;
function readsFile(share: string, run: string) {
  if (!journal) throw new TeamError("unavailable");
  const id = createHash("sha256").update(JSON.stringify([share, run])).digest("hex");
  return join(journal.folder, id + ".reads");
}

export function readRecorder(share: string, run: string) {
  const hash = createHash("sha256");
  let bytes = 0;
  return async (groups: ReadGroup[]): Promise<ReadIndex> => {
    const path = readsFile(share, run);
    const data = Buffer.from(JSON.stringify(groups) + "\n");
    if (bytes + data.length > maxReadBytes) throw new TeamError("unsupported");
    const flags = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_APPEND | constants.O_NONBLOCK;
    const file = await open(path, bytes ? flags : flags | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size !== bytes) throw new TeamError("failed");
      await file.writeFile(data);
      await file.sync();
      if (!bytes) await syncFolder(dirname(path));
      bytes += data.length;
      return { bytes, digest: hash.update(data).copy().digest("hex") };
    } finally {
      await file.close();
    }
  };
}

/** Read only the referenced prefix. Never treat damaged state as an empty list. */
export async function readGroups(share: string, run: string, index: ReadIndex): Promise<ReadGroup[]> {
  try {
    if (!Number.isSafeInteger(index.bytes) || index.bytes <= 0 || index.bytes > maxReadBytes) {
      throw new TeamError("failed");
    }
    const file = await open(readsFile(share, run), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size < index.bytes) throw new TeamError("failed");
      const data = Buffer.alloc(index.bytes);
      for (let offset = 0; offset < data.length;) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (!bytesRead) throw new TeamError("failed");
        offset += bytesRead;
      }
      if (createHash("sha256").update(data).digest("hex") !== index.digest) throw new TeamError("failed");
      return data.toString("utf8").trimEnd().split("\n").flatMap(line => JSON.parse(line) as ReadGroup[]);
    } finally {
      await file.close();
    }
  } catch (error) {
    throw new TeamError("failed", { cause: error });
  }
}

/** Replaces the file, and returns only once both it and its name are on disk. */
export async function save(file: string, text: string) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    await syncFolder(dirname(file));
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/**
 * `state` with whatever access `next` takes away. This much holds from the
 * moment it is decided, whether or not it can be saved.
 */
function withRevocations(state: TeamState, next: TeamState): TeamState {
  const result = structuredClone(state);
  result.ended ||= next.ended;
  for (const member of result.members) {
    const after = next.members.find((other) => other.id === member.id);
    if (after && after.epoch > member.epoch) Object.assign(member, after);
    if (after && (after.aiEpoch ?? 0) > (member.aiEpoch ?? 0)) {
      Object.assign(member, { aiAccess: false, aiEpoch: after.aiEpoch });
    }
  }
  for (const invite of result.invites) {
    const after = next.invites.find((other) => other.id === invite.id);
    // An invite closed by approving it is not a revocation: that needs saving first.
    if (after?.state === "closed" && !after.member) invite.state = "closed";
  }
  const granted = result.fileGrants;
  if (granted) {
    const kept = granted.grants.filter((grant) =>
      next.fileGrants?.grants.some((other) => other.tree === grant.tree && other.path === grant.path));
    if (kept.length < granted.grants.length) {
      result.fileGrants = { policy: Math.max(granted.policy, next.fileGrants?.policy ?? 0), grants: kept };
    }
  }
  return result;
}

/** Ends a pending record whose write counts. The record itself is one line. */
const commitMark = "\ncommitted\n";

/** The mark may be on disk although writing it failed. */
class Uncertain extends Error {}

/**
 * Makes `next` the record. `safe` is `next` without anything it grants. Returns
 * only after the sync that a restart needs in order to find `next`. `pending` is
 * called once `safe` is sure to be on disk.
 */
async function commit(file: string, safe: string, next: string, pending?: () => void, beforeCommit?: () => void) {
  await save(pendingOf(file), safe);
  pending?.();
  await save(file, next);
  await markCommitted(file, beforeCommit);
  // A marked record that stays, or that a power cut brings back, says the same.
  await unlink(pendingOf(file)).catch(() => {});
}

async function markCommitted(file: string, beforeCommit?: () => void) {
  const handle = await open(pendingOf(file), "r+");
  try {
    const { size } = await handle.stat();
    beforeCommit?.();
    try {
      const { bytesWritten } = await handle.write(commitMark, size);
      if (bytesWritten !== commitMark.length) throw new Error("Short write");
      await handle.sync();
    } catch (error) {
      if (await takeBack(handle, size, file)) throw error;
      throw new Uncertain("The commit mark may have been saved", { cause: error });
    }
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Two ways to undo a mark that was not synced. True once one is on disk. */
async function takeBack(handle: FileHandle, size: number, file: string) {
  const cut = await handle.truncate(size).then(() => handle.sync()).then(() => true, () => false);
  if (cut) return true;
  // Without the new record, the pending one is all a restart has, marked or not.
  return unlink(file).then(() => syncFolder(dirname(file))).then(() => true, () => false);
}

/** A record on disk and whether it is marked, or nothing when there is no file. */
async function read(path: string): Promise<{ state: TeamState; marked: boolean } | undefined> {
  try {
    const text = await readFile(path, "utf8");
    // A torn mark can also read as zeros, which the record never holds.
    const line = text.search(/[\n\0]/);
    const state = JSON.parse(line < 0 ? text : text.slice(0, line)) as TeamState;
    if (state.version !== 1 || !Array.isArray(state.members) || !Array.isArray(state.invites)) {
      throw new Error("Unknown record");
    }
    return { state, marked: line >= 0 && text.slice(line) === commitMark };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new TeamError("failed");
  }
}

/** Serves nothing of a share until what a failed write left is settled. */
async function load(current: Journal, share: string, file: string): Promise<Entry> {
  const held = current.entries.get(share);
  if (held) return held;
  const pending = await read(pendingOf(file));
  const record = pending && !pending.marked ? undefined : await read(file);
  const found = record ?? pending;
  // Or another spelling of this file's name.
  if (!found || found.state.share !== share) throw new TeamError("not_found");
  let { state } = found;
  const lost = unwritten.get(file);
  if (lost) state = withRevocations(lost.state, state);
  if (pending || lost) {
    const text = JSON.stringify(state);
    await commit(file, text, text, lost && covering(lost)).catch((error) => {
      // What a close left in doubt stays so until this write gets through.
      throw lost ? stillUnsaved([lost], error) : new TeamError("failed", { cause: error });
    });
    unwritten.delete(file);
  }
  const entry = { state, unsaved: false, exposed: false, doubt: false };
  current.entries.set(share, entry);
  return entry;
}

/** Tries an unsaved record again until it is on disk. */
function retry(current: Journal, share: string, delay = 1_000) {
  if (current !== journal || current.retries.has(share)) return;
  const timer = setTimeout(async () => {
    const saved = await transact(share, () => {}).then(() => true, () => false);
    current.retries.delete(share);
    if (!saved) retry(current, share, Math.min(delay * 2, 60_000));
  }, delay);
  timer.unref();
  current.retries.set(share, timer);
}

/** Starts the record of a new share. Refuses an ID that was ever used. */
export function createState(state: TeamState, beforeCommit?: () => void): Promise<void> {
  return serial(state.share, async (current, file) => {
    try {
      await mkdir(current.folder, { recursive: true, mode: 0o700 });
      await syncFolder(dirname(current.folder));
      // Compared here, as a disk that tells cases apart would keep both spellings.
      const own = [file, pendingOf(file)].map((path) => basename(path).toLowerCase());
      const names = await readdir(current.folder);
      if (names.some((name) => own.includes(name.toLowerCase()))) throw new TeamError("not_allowed");
      const text = JSON.stringify(state);
      let begun = false;
      try {
        // A restart in the middle finds a share that nobody can use.
        await commit(file, JSON.stringify({ ...state, ended: true }), text, () => { begun = true; }, beforeCommit);
      } catch (error) {
        // The record goes first: while the unmarked pending one stays, it wins.
        const removed = await rm(file, { force: true })
          .then(() => rm(pendingOf(file), { force: true }))
          .then(() => syncFolder(current.folder))
          .then(() => true, () => false);
        if (removed && error instanceof TeamError && error.code === "interrupted") throw error;
        const outcome = begun && !removed ? "indeterminate" : "failed";
        throw new TeamSaveError(outcome, outcome === "failed", { cause: error });
      }
      current.entries.set(state.share, {
        state: JSON.parse(text) as TeamState, unsaved: false, exposed: false, doubt: false,
      });
    } catch (error) {
      throw error instanceof TeamError ? error : new TeamError("failed", { cause: error });
    }
  });
}

/**
 * Reads, changes and saves one share's record as one step. `update` must be
 * synchronous; if it throws, nothing changes. Never creates a share.
 */
export function transact<T>(share: string, update: (state: TeamState) => T): Promise<T> {
  return serial(share, async (current, file) => {
    const entry = await load(current, share, file);
    const before = JSON.stringify(entry.state);
    const next = JSON.parse(before) as TeamState;
    const result = update(next);
    if (result instanceof Promise) throw new Error("A team update cannot wait");
    const after = JSON.stringify(next);
    if (after === before && !entry.unsaved) return result;

    // Access that is being taken away stops here, before anything is awaited.
    entry.state = withRevocations(entry.state, next);
    const safe = JSON.stringify(entry.state);
    let covered = false;
    // Any mark an earlier write left in doubt is replaced along with its record.
    const pending = () => { covered = true; entry.doubt = false; };
    try {
      await commit(file, safe, after, pending);
    } catch (error) {
      const uncertain = error instanceof Uncertain;
      entry.doubt ||= uncertain && after !== safe;
      // Try to leave the disk at what was confirmed, without the access taken away.
      let replaced = false;
      const settling = () => { pending(); replaced = true; };
      entry.unsaved = await commit(file, safe, safe, settling).then(() => false, () => true);
      entry.exposed = !covered && (entry.exposed || safe !== before);
      if (entry.unsaved) retry(current, share);
      // While an earlier grant is in doubt, this may be a repeat of it: not "failed".
      const outcome = entry.doubt || (uncertain && !replaced) ? "indeterminate" : "failed";
      throw new TeamSaveError(outcome, !entry.exposed && !entry.doubt, { cause: error });
    }
    entry.state = JSON.parse(after) as TeamState;
    entry.unsaved = entry.exposed = entry.doubt = false;
    return result;
  });
}

export const digestOf = (request: TeamRequest) =>
  createHash("sha256").update(JSON.stringify([request.action, request.body])).digest("hex");

/** How a request ended. One with neither was asked for and is not known to have ended. */
export interface Outcome<T = unknown> {
  answer?: T;
  failed?: TeamErrorCode;
}

/** What is written down of this member's request, if anything. */
export function recorded<T = unknown>(
  state: Readonly<TeamState>, member: string, request: TeamRequest,
): Outcome<T> | undefined {
  const found = state.requests.find((r) => r.member === member && r.request === request.request);
  if (!found) return undefined;
  const result = found.result as Outcome<T> & { digest: string };
  // A repeat asks the same thing; anything else under the ID is a mistake.
  if (result.digest !== digestOf(request)) throw new TeamError("invalid");
  return result;
}

/** Writes down what is asked, and nothing yet of how it ended. */
export const intend = (state: TeamState, member: string, request: TeamRequest) =>
  void state.requests.push({ member, request: request.request, result: { digest: digestOf(request) } });

/** Writes down how a request ended. */
export function conclude(state: TeamState, member: string, request: TeamRequest, outcome: Outcome) {
  const found = state.requests.find((r) => r.member === member && r.request === request.request);
  const result = { digest: digestOf(request), ...outcome };
  if (found) found.result = result;
  else state.requests.push({ member, request: request.request, result });
}

/** What this member was already answered under this request ID, if anything. */
export const answered = <T = string>(state: Readonly<TeamState>, actor: Actor, request: TeamRequest): T | undefined =>
  recorded<T>(state, actor.member, request)?.answer;

/** Saved by the same `transact` that decides, so that a repeat cannot decide again. */
export const answer = (state: TeamState, actor: Actor, request: TeamRequest, given: unknown) =>
  conclude(state, actor.member, request, { answer: given });

/** Saved with the decision itself, so that no failed write of the history loses it. */
export const owe = (state: TeamState, request: string, after: number, entries: HistoryEntry[]) =>
  void (state.untold ??= []).push({ request, after, entries });
