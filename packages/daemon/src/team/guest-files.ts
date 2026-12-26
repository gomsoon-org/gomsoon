/**
 * The host side of moving work files into and out of a guest. The source is a
 * prefiltered private copy. The guest's answer is untrusted: it may only create
 * new files and folders inside an empty result directory, never links. A link it
 * reports is handed on as words, and only one that cannot lead out of the tree.
 * Of an entry the guest will not send, only its name is noted.
 */
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readlink, realpath, rm, type FileHandle } from "node:fs/promises";
import { join, sep } from "node:path";

export type FileFrame =
  | { t: "dir" | "file"; path: string; mode: number }
  | { t: "link"; path: string; target: string }
  /** Something the guest found and will not send, such as a link out of the tree. */
  | { t: "unsupported"; path: string }
  | { t: "chunk"; data: string };

/** A link the guest reported, or only the name of an entry that cannot be taken. */
export type ResultLink = { path: string; target: string } | { path: string; unsupported: true };

// The guest's work volume is 512 MiB, part of which builds need for themselves.
export const maxBytes = 384 * 1024 * 1024;
export const maxEntries = 100_000;
const chunkBytes = 48 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

const unsupported = (path: string) => new Error("Unsupported file system entry: " + JSON.stringify(path.slice(0, 200)));

/**
 * A relative target that cannot lead out of the tree, even through other such
 * links: any `..` comes first, and no more of them than the link is deep.
 */
export function safeLinkTarget(path: string, target: string): boolean {
  if (typeof target !== "string" || !target || target.length > 1024 || target.includes("\0")) return false;
  const parts = target.split("/");
  let up = 0;
  while (parts[up] === "..") up++;
  return up < path.split("/").length && parts.slice(up).every((part) => part && part !== "." && part !== "..");
}

/** Checks the whole tree before the first frame, so a refused one stages nothing. */
export async function sourceFrames(root: string): Promise<AsyncIterable<FileFrame>> {
  if (!(await lstat(root)).isDirectory()) throw unsupported(root);
  const entries: Exclude<FileFrame, { t: "chunk" }>[] = [];
  let total = 0;
  async function walk(parent: string) {
    for (const raw of await readdir(join(root, parent), { encoding: "buffer" })) {
      let name: string;
      try {
        name = utf8.decode(raw);
      } catch {
        throw unsupported(parent + "/" + raw.toString("latin1"));
      }
      const path = parent ? parent + "/" + name : name;
      const info = await lstat(join(root, path));
      if (info.isSymbolicLink()) {
        const target = utf8.decode(await readlink(join(root, path), { encoding: "buffer" }));
        if (!safeLinkTarget(path, target)) throw unsupported(path);
        if (entries.length >= maxEntries) throw new Error("Unsupported work size");
        entries.push({ t: "link", path, target });
        continue;
      }
      // Dependencies are installed in the guest and never collected back.
      const folder = info.isDirectory() && name !== "node_modules";
      if ((!folder && !(info.isFile() && info.nlink === 1)) || info.mode & 0o7000) throw unsupported(path);
      total += folder ? 0 : info.size;
      if (entries.length >= maxEntries || total > maxBytes) throw new Error("Unsupported work size");
      entries.push({ t: folder ? "dir" : "file", path, mode: info.mode & 0o777 });
      if (folder) await walk(path);
    }
  }
  await walk("");
  return (async function* () {
    const buffer = Buffer.alloc(chunkBytes);
    for (const entry of entries) {
      yield entry;
      if (entry.t !== "file") continue;
      const handle = await open(join(root, entry.path), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        for (;;) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length);
          if (!bytesRead) break;
          yield { t: "chunk" as const, data: buffer.toString("base64", 0, bytesRead) };
        }
      } finally {
        await handle.close();
      }
    }
  })();
}

const within = (parent: string, child: string) => child === parent || child.startsWith(parent + sep);

export async function resultWriter(root: string, ...sources: string[]) {
  const info = await lstat(root);
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.() || (await readdir(root)).length) {
    throw new Error("Results need an empty private directory");
  }
  for (const source of sources) {
    const [a, b] = await Promise.all([realpath(root), realpath(source)]);
    if (within(a, b) || within(b, a)) throw new Error("Results must not overlap the source");
  }
  const folders = new Map<string, number>();
  const files = new Set<string>();
  const links: ResultLink[] = [];
  // Links and refused entries are not made, so their names are kept apart here,
  // as a Mac volume would.
  const notedNames = new Set<string>();
  const top = new Set<string>();
  let current: { handle: FileHandle; mode: number } | undefined;
  let total = 0;

  async function closeFile() {
    const file = current;
    current = undefined;
    if (!file) return;
    try {
      await file.handle.chmod(file.mode);
    } finally {
      await file.handle.close();
    }
  }

  return {
    /** The links the guest reported. None of them is made on the host. */
    links,
    async add(frame: FileFrame) {
      if (frame.t === "chunk") {
        if (!current || typeof frame.data !== "string") throw new Error("Invalid file content from the guest");
        const bytes = Buffer.from(frame.data, "base64");
        if ((total += bytes.length) > maxBytes) throw new Error("Unsupported work size");
        await current.handle.writeFile(bytes);
        return;
      }
      await closeFile();
      const { t, path } = frame;
      const mode = frame.t === "dir" || frame.t === "file" ? frame.mode : 0;
      if (!["dir", "file", "link", "unsupported"].includes(t) || typeof path !== "string" || !Number.isInteger(mode) ||
          mode < 0 || mode > 0o777) {
        throw new Error("Unsupported entry from the guest");
      }
      const parts = path.split("/");
      if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\0")) ||
          (parts.length > 1 && !folders.has(parts.slice(0, -1).join("/")))) {
        throw unsupported(path);
      }
      if (folders.size + files.size + links.length >= maxEntries) throw new Error("Unsupported work size");
      const name = path.toLowerCase();
      if (notedNames.has(name)) throw unsupported(path);
      if (frame.t === "link" || frame.t === "unsupported") {
        const used = [...folders.keys(), ...files].some((other) => other.toLowerCase() === name);
        if (used || (frame.t === "link" && !safeLinkTarget(path, frame.target))) throw unsupported(path);
        notedNames.add(name);
        // Built here, so that nothing else the guest sent along is kept.
        links.push(frame.t === "link" ? { path, target: frame.target } : { path, unsupported: true });
        return;
      }
      const target = join(root, ...parts);
      try {
        // Both calls fail on an existing name, including one that differs only in case.
        if (t === "dir") await mkdir(target, { mode: 0o700 });
        else current = { handle: await open(target, "wx", 0o600), mode };
      } catch {
        throw unsupported(path);
      }
      if (parts.length === 1) top.add(path);
      if (t === "dir") folders.set(path, mode);
      else files.add(path);
    },
    /** Folder modes come last, so a read-only folder can still be filled. */
    async finish() {
      await closeFile();
      for (const [path, mode] of [...folders].reverse()) await chmod(join(root, path), mode);
    },
    async abort() {
      await current?.handle.close().catch(() => {});
      current = undefined;
      for (const path of folders.keys()) await chmod(join(root, path), 0o700).catch(() => {});
      for (const path of top) await rm(join(root, path), { recursive: true, force: true });
    },
  };
}
