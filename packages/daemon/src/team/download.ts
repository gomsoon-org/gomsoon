/**
 * The bytes of a shared file or of a message's file. One version of a file is
 * pinned when the transfer is asked for, and before every part the member's
 * access, the version and the rules that let the path through are looked at
 * again. A part that was read is not handed over if any of that has changed.
 */
import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import type { Actor } from "@gomsoon/protocol";
import { guarded, openSeen, reading, sameStamp, stillCurrent, treeView, type Stamp } from "./files.js";
import { attachmentFile } from "./history.js";
import { survey } from "./ignore.js";
import { TeamError } from "./journal.js";
import { authorized } from "./roster.js";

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
          return reading(view.root, () => part(view.root, path, stamp, at, Math.min(PART_BYTES, size - at)));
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

export async function* download(actor: Actor, tree: string, relative: string): AsyncIterable<Uint8Array> {
  yield* (await openDownload(actor, tree, relative)).chunks();
}
