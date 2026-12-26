/**
 * The host's record of each shared project: who may access it and in what order
 * things were decided. The daemon that holds the home folder is the only
 * writer, and all reads and writes of one share take turns. Nothing is reported
 * done before it is on disk.
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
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
}

interface Journal {
  folder: string;
  entries: Map<string, Entry>;
  queues: Map<string, Promise<unknown>>;
}

let journal: Journal | undefined;

/**
 * Sets where the records are: the daemon's home folder, else GOMSOON_HOME, else
 * the default. Nothing else in the team modules works before this.
 */
export function openTeam(homeDir?: string): void {
  const home = homeDir ?? process.env["GOMSOON_HOME"] ?? join(homedir(), ".gomsoon");
  const folder = join(home, "team");
  if (journal && journal.folder !== folder) throw new Error("Another team folder is already open");
  journal ??= { folder, entries: new Map(), queues: new Map() };
}

/** Refuses everything from now on, and waits for the writes already accepted. */
export async function closeJournal(): Promise<void> {
  const closing = journal;
  journal = undefined;
  await Promise.all(closing?.queues.values() ?? []);
}

/** What one share's access stands at right now, for checks that must not wait. */
export function committed(share: string): Readonly<TeamState> | undefined {
  return journal?.entries.get(share)?.state;
}

function serial<T>(share: string, job: (open: Journal, file: string) => Promise<T>): Promise<T> {
  const current = journal;
  if (!current) return Promise.reject(new TeamError("unavailable"));
  // The share ID names a file.
  if (!TeamIdSchema.safeParse(share).success) return Promise.reject(new TeamError("not_found"));
  // Two spellings of one name can be the same file.
  const key = share.toLowerCase();
  const result = (current.queues.get(key) ?? Promise.resolve())
    .then(() => job(current, join(current.folder, share + ".json")));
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

async function load(current: Journal, share: string, file: string): Promise<Entry> {
  const held = current.entries.get(share);
  if (held) return held;
  let state: TeamState;
  try {
    state = JSON.parse(await readFile(file, "utf8")) as TeamState;
    if (state.version !== 1 || !Array.isArray(state.members) || !Array.isArray(state.invites)) {
      throw new Error("Unknown record");
    }
  } catch (error) {
    throw new TeamError((error as NodeJS.ErrnoException).code === "ENOENT" ? "not_found" : "failed");
  }
  // Another spelling of this file's name.
  if (state.share !== share) throw new TeamError("not_found");
  const entry = { state, unsaved: false };
  current.entries.set(share, entry);
  return entry;
}

/** Starts the record of a new share. Refuses an ID that was ever used. */
export function createState(state: TeamState): Promise<void> {
  return serial(state.share, async (current, file) => {
    try {
      await mkdir(current.folder, { recursive: true, mode: 0o700 });
      await syncFolder(dirname(current.folder));
      const taken = await stat(file).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return false;
      });
      if (taken) throw new TeamError("not_allowed");
      const text = JSON.stringify(state);
      try {
        await save(file, text);
      } catch (error) {
        await rm(file, { force: true });
        throw error;
      }
      current.entries.set(state.share, { state: JSON.parse(text) as TeamState, unsaved: false });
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
    try {
      await save(file, after);
    } catch (error) {
      // The new record may or may not be on disk. Put back what was confirmed,
      // without the access already taken away; the next turn tries again.
      entry.unsaved = await save(file, JSON.stringify(entry.state)).then(() => false, () => true);
      throw new TeamError("failed", { cause: error });
    }
    entry.state = JSON.parse(after) as TeamState;
    entry.unsaved = false;
    return result;
  });
}
