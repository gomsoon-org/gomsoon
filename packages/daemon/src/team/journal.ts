/**
 * The host's record of each shared project: who may access it and in what order
 * things were decided. The daemon that holds the home folder is the only
 * writer, and all reads and writes of one share take turns. Nothing is reported
 * done before it is on disk.
 *
 * A write first puts a pending record beside the old one: the old state without
 * whatever is being taken away. While it is there, a restart comes back to it.
 * Removing it, after the new record is synced, is what makes the write count.
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { TeamIdSchema, type Actor, type Invite, type TeamResponse } from "@gomsoon/protocol";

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
  /** Whether a restart now is sure to keep out everyone who is kept out now. */
  constructor(readonly survivesRestart: boolean, options?: ErrorOptions) {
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

export interface TeamState {
  version: 1;
  share: string;
  project: string;
  ended: boolean;
  members: TeamMember[];
  invites: TeamInvite[];
  /** What the host already answered, so that a repeated request is not run twice. */
  requests: { member: string; request: string; result: unknown }[];
  /** Runs in the order they finished. */
  completed: string[];
  /** What was decided about each finished run's changes. */
  publications: { run: string; state: string }[];
}

interface Entry {
  state: TeamState;
  /** The last write failed, so the disk may not match `state`. */
  unsaved: boolean;
  /** A restart could give back access that `state` no longer has. */
  exposed: boolean;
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
 * Records that a close could not save, by file. Reopening still refuses what
 * they took away. They only ever take access away from what is on disk.
 */
const unwritten = new Map<string, TeamState>();

/**
 * Sets where the records are: the daemon's home folder, else GOMSOON_HOME, else
 * the default. Nothing else in the team modules works before this.
 */
export function openTeam(homeDir?: string): void {
  const home = homeDir ?? process.env["GOMSOON_HOME"] ?? join(homedir(), ".gomsoon");
  const folder = join(home, "team");
  if (closing) throw new Error("The team folder is still closing");
  if (journal && journal.folder !== folder) throw new Error("Another team folder is already open");
  journal ??= { folder, entries: new Map(), queues: new Map(), retries: new Map() };
}

/**
 * Refuses everything from the call on, then waits for the writes already
 * accepted and tries once more to save what was not. Rejects if some stays
 * unsaved.
 */
export function closeJournal(): Promise<void> {
  const open = journal;
  if (!open) return closing ?? Promise.resolve();
  journal = undefined;
  for (const timer of open.retries.values()) clearTimeout(timer);
  closing = (async () => {
    await Promise.all(open.queues.values());
    let failed: Entry[] = [];
    for (const [share, entry] of open.entries) {
      if (!entry.unsaved) continue;
      const file = recordOf(open, share);
      const text = JSON.stringify(entry.state);
      await commit(file, text, text).then(() => unwritten.delete(file), () => {
        unwritten.set(file, entry.state);
        failed.push(entry);
      });
    }
    if (failed.length) throw new TeamSaveError(!failed.some((entry) => entry.exposed));
  })().finally(() => { closing = undefined; });
  return closing;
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
  return names.flatMap((name) => /^([^.]+)\.json$/.exec(name)?.[1] ?? []);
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

/** Replaces the file, and returns only once both it and its name are on disk. */
async function save(file: string, text: string) {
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
  }
  for (const invite of result.invites) {
    const after = next.invites.find((other) => other.id === invite.id);
    // An invite closed by approving it is not a revocation: that needs saving first.
    if (after?.state === "closed" && !after.member) invite.state = "closed";
  }
  return result;
}

/**
 * Makes `next` the record. `safe` is `next` without anything it grants. Every
 * sync that success depends on is made before the pending record goes, so no
 * failure, and no failure to undo it, can leave a grant that was reported as
 * failed. `pending` is called once `safe` is sure to be on disk.
 */
async function commit(file: string, safe: string, next: string, pending?: () => void) {
  await save(pendingOf(file), safe);
  pending?.();
  await save(file, next);
  await unlink(pendingOf(file));
  // Keeps a power cut from bringing the pending record back. That would only
  // take access away again, so success does not depend on it.
  await syncFolder(dirname(file)).catch(() => {});
}

/** A record on disk, or nothing when there is no such file. */
async function read(path: string): Promise<TeamState | undefined> {
  try {
    const state = JSON.parse(await readFile(path, "utf8")) as TeamState;
    if (state.version !== 1 || !Array.isArray(state.members) || !Array.isArray(state.invites)) {
      throw new Error("Unknown record");
    }
    return state;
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
  let state = pending ?? await read(file);
  // Or another spelling of this file's name.
  if (!state || state.share !== share) throw new TeamError("not_found");
  const lost = unwritten.get(file);
  if (lost) state = withRevocations(state, lost);
  if (pending || lost) {
    const text = JSON.stringify(state);
    await commit(file, text, text).catch((error) => {
      throw new TeamError("failed", { cause: error });
    });
    unwritten.delete(file);
  }
  const entry = { state, unsaved: false, exposed: false };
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
export function createState(state: TeamState): Promise<void> {
  return serial(state.share, async (current, file) => {
    try {
      await mkdir(current.folder, { recursive: true, mode: 0o700 });
      await syncFolder(dirname(current.folder));
      for (const path of [file, pendingOf(file)]) {
        const taken = await stat(path).then(() => true, (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        });
        if (taken) throw new TeamError("not_allowed");
      }
      const text = JSON.stringify(state);
      try {
        // A restart in the middle finds a share that nobody can use.
        await commit(file, JSON.stringify({ ...state, ended: true }), text);
      } catch (error) {
        // The record goes first: while the pending one stays, it wins.
        await rm(file, { force: true }).then(() => rm(pendingOf(file), { force: true })).catch(() => {});
        throw error;
      }
      current.entries.set(state.share, { state: JSON.parse(text) as TeamState, unsaved: false, exposed: false });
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
    const pending = () => { covered = true; };
    try {
      await commit(file, safe, after, pending);
    } catch (error) {
      // Try to leave the disk at what was confirmed, without the access taken away.
      entry.unsaved = await commit(file, safe, safe, pending).then(() => false, () => true);
      entry.exposed = !covered && (entry.exposed || safe !== before);
      if (entry.unsaved) retry(current, share);
      throw new TeamSaveError(!entry.exposed, { cause: error });
    }
    entry.state = JSON.parse(after) as TeamState;
    entry.unsaved = entry.exposed = false;
    return result;
  });
}
