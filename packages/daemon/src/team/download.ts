/**
 * The bytes of a shared file or of a message's file. One version of a file is
 * pinned when the transfer is asked for, and before every part the member's
 * access, the version and the rules that let the path through are looked at
 * again. A part that was read is not handed over if any of that has changed.
 */
import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import type { Actor } from "@gomsoon/protocol";
import { endedRun, nameable, resultOf, reviewHeld, stillEnded, stillHeld } from "./conflicts.js";
import { resultLinks } from "./merge.js";
import { guarded, openSeen, reading, sameStamp, stillCurrent, treeView, type Stamp } from "./files.js";
import { attachmentFile } from "./history.js";
import { survey } from "./ignore.js";
import { TeamError } from "./journal.js";
import { authorized } from "./roster.js";
import { changedFiles, gitIgnores, type Snapshot } from "./snapshot.js";

/** Small enough that little is under way when access ends. */
const PART_BYTES = 256 * 1024;

export const maySend = (active: boolean, sameVersion: boolean): boolean => active && sameVersion;

export interface Download {
  size: number;
  /** When the version being sent was written, in milliseconds since 1970. */
  revision: number;
  /** Read one part at a time: the next is looked at only when it is asked for. */
  chunks(): AsyncIterable<Uint8Array>;
}

async function part(root: string, path: string, seen: Stamp, at: number, length: number): Promise<Uint8Array> {
  const handle = await openSeen(root, path, seen);
  try {
    const bytes = new Uint8Array(length);
    for (let done = 0; done < length;) {
      const { bytesRead } = await handle.read(bytes, done, length - done, at + done);
      if (!bytesRead) throw new TeamError("stale");
      done += bytesRead;
    }
    // Written to while it was read.
    if (!sameStamp(await handle.stat({ bigint: true }), seen)) throw new TeamError("stale");
    return bytes;
  } finally {
    await handle.close();
  }
}

/** Refuses the part unless access and version still hold, with nothing awaited after this. */
function release(actor: Actor, sameVersion: boolean): void {
  const active = authorized(actor);
  if (!maySend(active, sameVersion)) throw new TeamError(active ? "stale" : "not_allowed");
}

/** The files whose rules can take `path` out of what is shared, as they are now. */
async function rulesOver(paths: string[]): Promise<string> {
  const files = new Set<string>();
  for (const path of paths) {
    for (let folder = dirname(path); ; folder = dirname(folder)) {
      for (const name of [".gitignore", ".gomsoonignore", ".git/info/exclude"]) files.add(join(folder, name));
      if (dirname(folder) === folder) break;
    }
  }
  const found = await Promise.all([...files].map((file) => lstat(file, { bigint: true }).then(
    (info) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
    () => "",
  )));
  return found.join();
}

export function openDownload(actor: Actor, tree: string, relative: string): Promise<Download> {
  return guarded(async () => {
    const view = await treeView(actor, tree);
    const found = await reading(view.root, () => survey(view));
    const named = new Map(found.entries.map((entry) => [entry.path, entry]));
    let entry = named.get(relative);
    const link = entry?.type === "link" ? entry : undefined;
    // A shared link leads to a shared file, or survey would not have kept it.
    if (link) entry = named.get(posix.join(posix.dirname(link.path), link.target));
    if (entry?.type !== "file") throw new TeamError("not_found");
    const { path, stamp } = entry;
    const paths = [join(view.root, relative), join(view.root, path)];
    const rules = await rulesOver(paths);
    stillCurrent(actor, view);
    const size = Number(stamp.size);

    async function* chunks() {
      for (let at = 0; at < size; at += PART_BYTES) {
        const bytes = await guarded(async () => {
          const now = await treeView(actor, tree);
          const same = now.root === view.root && now.dev === view.dev && now.ino === view.ino &&
            (await rulesOver(paths)) === rules &&
            (!link || (await readlink(join(view.root, link.path)).catch(() => undefined)) === link.original);
          if (!same) throw new TeamError("stale");
          // Not held while the part is on its way: a change to the tree does not wait for a member.
          return reading(view.root, async () => {
            // Asked of git each time: the host user's own exclusions are in no file that is watched here.
            const asked = [...new Set([relative, path])].filter((name) => !view.grants.has(name));
            const { ignored, unknown } = await gitIgnores(view, found, asked);
            if (ignored.size || unknown.size) throw new TeamError("stale");
            return part(view.root, path, stamp, at, Math.min(PART_BYTES, size - at));
          });
        });
        release(actor, true);
        stillCurrent(actor, view);
        yield bytes;
      }
    }
    return { size, revision: Math.max(0, Number(stamp.mtimeNs / 1_000_000n)), chunks };
  });
}

/** A file sent with a message of a chat, by the reference its history gave. */
export function openAttachment(actor: Actor, tree: string, chat: string, attachment: string): Promise<Download> {
  return guarded(async () => {
    const file = await attachmentFile(actor, tree, chat, attachment);
    // The folder's real path: nothing on the way to it may be a link when it is opened.
    const folder = await realpath(dirname(file.path));
    const stamp = await lstat(join(folder, basename(file.path)), { bigint: true });
    if (!stamp.isFile() || stamp.nlink !== 1n || stamp.size !== BigInt(file.size)) throw new TeamError("not_found");

    async function* chunks() {
      for (let at = 0; at < file.size; at += PART_BYTES) {
        release(actor, true);
        const bytes = await guarded(() =>
          part(folder, basename(file.path), stamp, at, Math.min(PART_BYTES, file.size - at)));
        release(actor, true);
        yield bytes;
      }
    }
    return { size: file.size, revision: Math.max(0, Number(stamp.mtimeNs / 1_000_000n)), chunks };
  });
}

/** A file of a run's collected work: a regular file in the host's own folder for it. */
async function resultFile(taken: Snapshot, path: string) {
  const root = await realpath(resultOf(taken).root);
  const stamp = await lstat(join(root, path), { bigint: true }).catch((error: Error) => {
    throw new TeamError("not_found", { cause: error });
  });
  if (!stamp.isFile() || stamp.nlink !== 1n) throw new TeamError("not_found");
  return { root, stamp, size: Number(stamp.size) };
}

/**
 * One file of a held change as the run left it, for whoever may see that change
 * and only while the file is shared. A deleted file or a link has no content.
 */
export function openHeld(
  actor: Actor, tree: string, run: string, revision: number, path: string,
): Promise<Download> {
  return guarded(async () => {
    const found = await reviewHeld(actor, run);
    if (found.tree !== tree) throw new TeamError("not_found");
    if (found.revision !== revision) throw new TeamError("stale");
    if (found.unlisted) throw new TeamError("unavailable");
    const { review, snapshot: taken } = found;
    if (!review || !taken || !nameable(review, path) || !review.files.some((file) => file.path === path) ||
        review.made.get(path)?.type !== "file") {
      throw new TeamError("not_found");
    }
    const { view, current } = review;
    const { root, stamp, size } = await resultFile(taken, path);
    // The project's rules for this name, as they are now.
    const paths = [join(view.root, path)];
    const rules = await rulesOver(paths);
    stillCurrent(actor, view);
    stillHeld(actor, run, revision);

    async function* chunks() {
      for (let at = 0; at < size; at += PART_BYTES) {
        const bytes = await guarded(async () => {
          const now = await treeView(actor, tree);
          const same = now.root === view.root && now.dev === view.dev && now.ino === view.ino &&
            (await rulesOver(paths)) === rules;
          if (!same) throw new TeamError("stale");
          const { ignored, unknown } = view.grants.has(path) ? { ignored: new Set(), unknown: new Set() }
            : await reading(view.root, () => gitIgnores(view, current, [path]));
          if (ignored.size || unknown.size) throw new TeamError("stale");
          return part(root, path, stamp, at, Math.min(PART_BYTES, size - at));
        });
        release(actor, true);
        stillCurrent(actor, view);
        stillHeld(actor, run, revision);
        yield bytes;
      }
    }
    return { size, revision, chunks };
  });
}

/**
 * The same once sharing has ended, for the host's own window alone: the files are
 * the owner's own. It takes no Actor and must reach no connection.
 */
export function openEnded(share: string, run: string, revision: number, path: string): Promise<Download> {
  return guarded(async () => {
    const taken = await endedRun(share, run, revision);
    const changed = await changedFiles(taken, resultOf(taken).root, await resultLinks(taken));
    if (!changed.some((file) => file.path === path && file.change !== "deleted")) throw new TeamError("not_found");
    const { root, stamp, size } = await resultFile(taken, path);

    async function* chunks() {
      for (let at = 0; at < size; at += PART_BYTES) {
        stillEnded(share, run, revision);
        const bytes = await guarded(() => part(root, path, stamp, at, Math.min(PART_BYTES, size - at)));
        stillEnded(share, run, revision);
        yield bytes;
      }
    }
    return { size, revision, chunks };
  });
}

export async function* download(actor: Actor, tree: string, relative: string): AsyncIterable<Uint8Array> {
  yield* (await openDownload(actor, tree, relative)).chunks();
}
