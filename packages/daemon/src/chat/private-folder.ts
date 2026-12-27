import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { OriginalChatFolderSchema, PRIVATE_WORKSPACE_PREFIX, type ChatSessionState } from "@gomsoon/protocol";

export function isPrivateWorkspace(state: ChatSessionState) {
  return state.projectId === null && state.workspaceId.startsWith(PRIVATE_WORKSPACE_PREFIX);
}

export function ownsPrivateWorkspace(state: ChatSessionState, id: unknown = state.workspaceId) {
  return isPrivateWorkspace(state) && !!state.cwd && id === state.workspaceId;
}

type Original = NonNullable<ChatSessionState["originalFolder"]>;

function allocatedPath(path: string, documents: string): boolean {
  const day = dirname(path);
  return dirname(day) === join(documents, "Gomsoon") && /^\d{4}-\d{2}-\d{2}$/.test(basename(day));
}

function checkIdentity(original: Original, ownerId: string, cwd: string) {
  if (original.sessionId !== ownerId || original.path !== cwd) throw new Error("Wrong chat directory");
  const current = identity(cwd);
  // Device numbers can change on remount. Only tolerate that with a known birth time.
  if (original.inode !== current.inode || original.birth !== current.birth ||
      (original.device !== current.device && current.birth === "0")) {
    throw new Error("Chat directory was replaced");
  }
}

export function verifyPrivateFolder(state: ChatSessionState, sessions: ReadonlyMap<string, ChatSessionState>, retained: ReadonlyMap<string, Original>) {
  const ownerId = state.workspaceId.slice(PRIVATE_WORKSPACE_PREFIX.length);
  const original = sessions.get(ownerId)?.originalFolder ?? retained.get(ownerId);
  if (!original) throw new Error("Missing original chat directory");
  checkIdentity(original, ownerId, state.cwd);
}

function folderName(title: string): string {
  const clean = title.normalize("NFC").replace(/[^\p{L}\p{N}\p{M} _.-]+/gu, " ");
  const name = Array.from(clean.replace(/\s+/g, " ").replace(/^[. ]+/, ""))
    .slice(0, 48).join("").replace(/[. ]+$/, "");
  return !name || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) ? "Chat" : name;
}

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || realpathSync(path) !== path) throw new Error("Invalid chat directory");
  return { device: String(stat.dev), inode: String(stat.ino), birth: String(stat.birthtimeNs) };
}

function ensureDirectory(path: string) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  identity(path);
}

function saveReservation(file: string, record: { sessionId: string; path: string }) {
  const temp = file + ".tmp";
  // One daemon holds the home lock. An interrupted write can only leave a
  // temporary file, never a partial reservation visible to the next send.
  try {
    unlinkSync(temp);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: "wx", flush: true });
  renameSync(temp, file);
}

function recordAllocation(state: ChatSessionState, reservation: string, path: string) {
  const original = { path, sessionId: state.sessionId, ...identity(path) };
  saveReservation(reservation, original);
  state.originalFolder = original;
  state.cwd = path;
}

// Stay inside sendTurn's synchronous admission section. No other send can see
// a directory without its identity, or claim the same draft while we allocate.
export function allocatePrivateFolder(
  state: ChatSessionState,
  title: string,
  reservation: string,
  removing?: (path: string) => boolean,
  documents = join(homedir(), "Documents"),
) {
  // The draft on disk can outlive a failed transcript write. Never infer
  // ownership from an existing name, even after an interrupted mkdir.
  let saved: string | undefined;
  try {
    saved = readFileSync(reservation, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (saved !== undefined) {
    const record = JSON.parse(saved);
    const pending = OriginalChatFolderSchema.pick({ sessionId: true, path: true }).strict().safeParse(record);
    if (pending.success) {
      const { sessionId, path } = pending.data;
      if (sessionId !== state.sessionId || !allocatedPath(path, documents) || removing?.(path)) {
        throw new Error("Invalid chat reservation");
      }
      identity(dirname(path));
      // Exclusive mkdir retries a pre-creation interruption but refuses to
      // adopt anything already there without a saved identity.
      mkdirSync(path, { mode: 0o700 });
      recordAllocation(state, reservation, path);
      return;
    }
    const original = OriginalChatFolderSchema.parse(record);
    if (removing?.(original.path)) throw new Error("Chat directory is being removed");
    checkIdentity(original, state.sessionId, original.path);
    state.originalFolder = original;
    state.cwd = original.path;
    return;
  }
  const now = new Date();
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map(n => String(n).padStart(2, "0")).join("-");
  const root = join(documents, "Gomsoon");
  const day = join(root, date);
  if (removing?.(day)) throw new Error("Chat directory is being removed");
  for (const path of [documents, root, day]) ensureDirectory(path);
  const name = folderName(title);
  for (const leaf of [name, name + "-" + randomUUID()]) {
    const path = join(day, leaf);
    if (removing?.(path)) throw new Error("Chat directory is being removed");
    // A crash between mkdir and identification leaves only an incomplete
    // reservation. Fail closed instead of adopting an unidentified directory.
    saveReservation(reservation, { path, sessionId: state.sessionId });
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      unlinkSync(reservation);
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    recordAllocation(state, reservation, path);
    return;
  }
  throw new Error("Chat directory already exists");
}

/** Compare both directions, including aliases of existing project roots. */
export function overlapsFolder(path: string, other: string): boolean {
  if (!other) return false;
  const overlaps = (candidate: string) => {
    const a = path.normalize().toLowerCase();
    const b = resolve(candidate).normalize().toLowerCase();
    return a === b || a.startsWith(b + "/") || b.startsWith(a + "/") || b === "/";
  };
  if (overlaps(other)) return true;
  try {
    return overlaps(realpathSync(other));
  } catch {
    return false;
  }
}

export function verifiedOriginal(state: ChatSessionState, documents = join(homedir(), "Documents")) {
  const original = state.originalFolder;
  if (!original || state.importedAt) return null;
  if (!allocatedPath(original.path, documents)) return null;
  try {
    checkIdentity(original, state.sessionId, original.path);
    // A repository can be created around an existing chat after allocation.
    for (let folder = original.path; ; folder = dirname(folder)) {
      if (lstatSync(join(folder, ".git"), { throwIfNoEntry: false })) return null;
      if (dirname(folder) === folder) break;
    }
    return original.path;
  } catch {
    return null;
  }
}
