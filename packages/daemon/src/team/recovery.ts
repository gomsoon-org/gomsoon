/**
 * Writing a decided change into its tree, and finishing or taking back one that
 * was cut short. Beside the run's copies are kept what each path had and what it
 * is to have, and a note of each path before it is touched.
 *
 * A file that is to be replaced or removed is first moved out of the tree, in one
 * step, and then looked at: an edit saved since the last look is put back. The
 * new file then goes only where nothing is. What was moved out is kept until the
 * whole change is in, and taking back returns that very file. Every path, also one
 * with nothing to write, is looked at again before the change is called done. The
 * tree's folder and those above the path are looked at right before each call
 * that puts a file there or takes one out. A written folder is synced before the
 * write is noted or another name of the file goes.
 * A change made elsewhere is never written over: where it stands on a noted path
 * the folder is closed, anywhere else what was written comes out again.
 *
 * What this does not give. A step is several calls, so a path can be seen without
 * its file between them, and a folder exchanged between the last look and the
 * call after it gets that one call. A program that holds a file open and writes
 * into it after the change is done writes into a copy that is no longer there. A
 * volume without hard links cannot put a file only where nothing is, and gets
 * nothing written.
 */
import {
  chmod, link, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, rmdir, symlink, unlink,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { decide } from "./conflicts.js";
import { writing } from "./files.js";
import { contentPath, copyTo, own, read, type LiveState, type ReadyPlan } from "./merge.js";
import { owe, recordedShares, save, transact, type Application, type TeamState } from "./journal.js";
import { fileVersion, folded, parents, releaseSnapshot, type FileChange, type Snapshot } from "./snapshot.js";

export { readable } from "./files.js";

/** What a step can leave at a path: a run changes files or deletes. */
type Written = Extract<LiveState, { type: "file" | "missing" }>;

interface Step {
  path: string;
  before: LiveState;
  after: Written;
}

/** Everything needed to finish or to take back, without looking at the plan again. */
interface Manifest {
  version: 1;
  /** Which folder the tree has to be. */
  dev: string;
  ino: string;
  files: FileChange[];
  /** Deletions first. */
  steps: Step[];
  /** The paths with nothing to write, and what each has to hold until the change is in. */
  kept: { path: string; state: LiveState }[];
  /** The folders above the steps that were there, each by which one it was. */
  folders: Record<string, string>;
}

/** What a path holds now. `alias`: only another spelling of it. `other`: nothing a step knows of. */
type Found = LiveState | { type: "alias" | "other" };

/** A change made elsewhere stands where a step would write. */
class Elsewhere extends Error {}

/** The folder at the tree's path, or one above a step's path, is not the one being written. */
class Moved extends Elsewhere {}

/** What one `applied` event can carry. */
const shownLimit = 10_000;

const applyFolder = (taken: Snapshot) => join(dirname(taken.root), "apply");
/** The first name tried for a file of ours that has to be made beside the one it replaces. */
const beside = (target: string, run: string, step: number) => join(dirname(target), `.gomsoon-apply-${run}-${step}`);

const identity = async (path: string) => {
  const found = await lstat(path, { bigint: true });
  return { directory: found.isDirectory(), id: `${found.dev}:${found.ino}` };
};

/** For a look at what may not be there. Any other failure says nothing about the tree. */
const absent = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  return undefined;
};

async function sync(path: string) {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const same = (a: Found, b: LiveState) =>
  a.type === "file" && b.type === "file" ? a.mode === b.mode && a.sha256 === b.sha256
    : a.type === "link" && b.type === "link" ? a.original === b.original
      : a.type === "missing" && b.type === "missing";

/** `same` for a path that nothing is written at, where another spelling is no file. */
const unchanged = (found: Found, state: LiveState) =>
  same(found, state) || (found.type === "alias" && state.type === "missing");

/** The file, link or nothing that is at `full`. */
async function stateOf(full: string): Promise<Found> {
  const found = await lstat(full).catch(absent);
  if (!found) return { type: "missing" };
  if (found.isSymbolicLink()) return { type: "link", original: await readlink(full) };
  // A file with another name elsewhere is not only the tree's.
  if (!found.isFile() || found.nlink > 1) return { type: "other" };
  const handle = await own(full)();
  try {
    return { type: "file", mode: found.mode & 0o777, sha256: (await read(handle)).sha256 };
  } finally {
    await handle.close();
  }
}

/** The file, link or nothing at a path, by that exact name and through real folders only. */
async function stateAt(root: string, folders: Manifest["folders"], path: string): Promise<Found> {
  const names = parents(path);
  let above = root;
  for (const [at, name] of names.entries()) {
    const part = name.slice(at ? names[at - 1]!.length + 1 : 0);
    const listed = await readdir(above);
    // Another spelling of the name is something else standing in its place.
    if (!listed.includes(part)) {
      return { type: listed.some((other) => folded(other) === folded(part)) ? "alias" : "missing" };
    }
    above = join(above, part);
    if (at === names.length - 1) break;
    const found = await identity(above);
    if (!found.directory || (folders[name] && folders[name] !== found.id)) return { type: "other" };
  }
  return stateOf(above);
}

/** Whether the tree is still the folder the application was prepared for. */
async function sameTree(root: string, manifest: Manifest): Promise<boolean> {
  const found = await identity(root).catch(absent);
  return !!found?.directory && found.id === `${manifest.dev}:${manifest.ino}`;
}

/** What a volume that has no hard links answers. */
const unlinkable = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";

/**
 * Whether each folder that a step goes in, or would be made in, can have a file
 * put only where nothing is. Tried with empty files of ours, removed at once.
 */
async function linkable(root: string, steps: Step[], run: string): Promise<boolean> {
  const folders = new Set<string>();
  for (const { path } of steps) {
    let folder = root;
    for (const name of parents(path).slice(0, -1)) {
      if (!(await identity(join(root, name)).catch(absent))?.directory) break;
      folder = join(root, name);
    }
    folders.add(folder);
  }
  for (const folder of folders) {
    const at = join(folder, `.gomsoon-apply-${run}-${randomUUID()}`);
    await (await open(at, "wx", 0o600)).close();
    try {
      await link(at, at + "-link");
      await rm(at + "-link");
    } catch (error) {
      if (!unlinkable.has(codeOf(error))) throw error;
      return false;
    } finally {
      await rm(at, { force: true });
    }
  }
  return true;
}

/**
 * Keeps what will be written and what is there now, before anything is written.
 * `changed`: the tree is no longer as the plan expects it. `unsupported`: its
 * volume cannot be written without risk to what appears meanwhile.
 */
export async function prepareApplication(
  plan: ReadyPlan, taken: Snapshot, root: string,
): Promise<"ready" | "changed" | "unsupported"> {
  const folder = applyFolder(taken);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { mode: 0o700 });
  const manifest: Manifest = {
    version: 1, dev: plan.dev, ino: plan.ino, files: plan.files, steps: [], kept: [], folders: {},
  };
  if (!(await sameTree(root, manifest))) return "changed";

  /** Keeps content under its hash, once. */
  const keep = async (sha256: string, from: string) => {
    const file = join(folder, sha256);
    if (await lstat(file).then(() => true, () => false)) return;
    await copyTo(file, sha256, own(from));
  };
  for (const { path, expect, write } of plan.paths) {
    for (const name of parents(path).slice(0, -1)) {
      const found = await identity(join(root, name)).catch(absent);
      if (found?.directory) manifest.folders[name] = found.id;
    }
    const found = await stateAt(root, manifest.folders, path);
    if (!(write ? same : unchanged)(found, expect)) return "changed";
    if (!write) {
      manifest.kept.push({ path, state: expect });
      continue;
    }
    if (expect.type === "file") await keep(expect.sha256, join(root, path));
    if (write.type === "file") await keep(write.sha256, contentPath(taken, write.sha256));
    const after: Written = write.type === "delete"
      ? { type: "missing" } : { type: "file", mode: write.mode, sha256: write.sha256 };
    manifest.steps.push({ path, before: expect, after });
  }
  manifest.steps.sort((a, b) => Number(b.after.type === "missing") - Number(a.after.type === "missing"));
  await save(join(folder, "steps.json"), JSON.stringify(manifest));
  await sync(dirname(folder));
  return (await linkable(root, manifest.steps, plan.run)) ? "ready" : "unsupported";
}

/** The whole lines of what was noted. One without its end was never acted on. */
async function notes(folder: string): Promise<string[]> {
  const text = await readFile(join(folder, "progress"), "utf8").catch(absent);
  return text?.split("\n").slice(0, -1) ?? [];
}

/**
 * The steps that were about to be taken, and so may have been, each with its last
 * mark: `+` begun, `=` written, `~` being taken back. `-` gives one up.
 */
async function marks(folder: string): Promise<Map<number, string>> {
  const found = new Map<number, string>();
  for (const line of await notes(folder)) {
    const entry = /^([-+=~])(\d+)$/.exec(line);
    if (!entry) continue;
    if (entry[1] === "-") found.delete(Number(entry[2]));
    else found.set(Number(entry[2]), entry[1]!);
  }
  return found;
}

/** A file or folder made in the tree on the way, by which one it is. */
interface Made {
  /** From the tree's root. */
  at: string;
  id: string;
  directory: boolean;
}

interface Writing {
  root: string;
  run: string;
  folder: string;
  manifest: Manifest;
  /** The folders that have to be the very ones they were, or that were made here. */
  folders: Manifest["folders"];
}

/** An empty line is put before each, which ends one that was cut short. */
async function addNote(folder: string, line: string): Promise<void> {
  const handle = await open(join(folder, "progress"), "a", 0o600);
  try {
    await handle.writeFile(`\n${line}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  // The first note makes the file, whose name has to last as long as the write.
  await sync(folder);
}

const note = (folder: string, step: number, mark: "+" | "-" | "=" | "~") => addNote(folder, mark + step);

/** `#`: a folder that was found on the way, held to like one made here (`@`) but never removed. */
async function noteMade({ root, folder }: Writing, path: string, kind: "@" | "#" = "@"): Promise<Made> {
  const made: Made = { at: relative(root, path), ...(await identity(path)) };
  await addNote(folder, kind + JSON.stringify(made));
  return made;
}

/** The notes of one kind. One that was cut short names nothing that was relied on. */
const noted = async <T>(folder: string, kind: "@" | "&" | "#"): Promise<T[]> =>
  (await notes(folder)).flatMap((line) => {
    if (!line.startsWith(kind)) return [];
    try {
      return [JSON.parse(line.slice(1)) as T];
    } catch {
      return [];
    }
  });

const made = (folder: string) => noted<Made>(folder, "@");

/** Where a step's own earlier file (`old`), or one of ours taken back (`gone`), is kept. */
type Slot = "old" | "gone";

const targetOf = ({ root, manifest }: Writing, index: number) => join(root, manifest.steps[index]!.path);

/** The file a step moved out of the tree, if it is there. */
async function aside(job: Writing, index: number, slot: Slot): Promise<string | undefined> {
  const near = (await noted<{ step: number; slot: Slot; at: string }>(job.folder, "&"))
    .filter((found) => found.step === index && found.slot === slot).map((found) => join(job.root, found.at));
  for (const at of [join(job.folder, `${slot}-${index}`), ...near]) {
    if (await lstat(at).catch(absent)) return at;
  }
  return undefined;
}

/** Removes another name of what is in the tree, once the folder it is in is on disk. */
async function removeSpare(spare: string, target: string): Promise<void> {
  await sync(dirname(target)).catch(absent);
  await rm(spare);
}

/**
 * Puts what was moved aside back, only where nothing has taken its place since.
 * Where it cannot be, both stay.
 */
async function restore(job: Writing, index: number, at: string): Promise<void> {
  const target = targetOf(job, index);
  const found = await lstat(at);
  await inPlace(job, index);
  try {
    if (found.isDirectory()) await rename(at, target);
    // A link is made anew, as a hard link to one would be a link to its target.
    else if (found.isSymbolicLink()) await symlink(await readlink(at), target);
    else await link(at, target);
  } catch (error) {
    if (codeOf(error) === "EEXIST" || unlinkable.has(codeOf(error))) throw new Elsewhere();
    throw error;
  }
  if (found.isDirectory()) await sync(dirname(target));
  else await removeSpare(at, target);
}

/**
 * Moves the step's path out of the tree, so that what is there at that moment is
 * what is looked at, and keeps it if it is what was to go. Otherwise it is put
 * back. It goes into the host's own folder, or beside the path under a name made
 * for this once, when the project is on another volume.
 */
async function moveAside(job: Writing, index: number, slot: Slot, expected: LiveState): Promise<string> {
  const target = targetOf(job, index);
  const earlier = await aside(job, index, slot);
  if (earlier) {
    if (!same(await stateOf(earlier), expected)) throw new Elsewhere();
    await removeSpare(earlier, target);
  }
  let at = join(job.folder, `${slot}-${index}`);
  const move = async () => {
    await inPlace(job, index);
    await rename(target, at);
  };
  await move().catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "EXDEV") throw error;
    at = `${beside(target, job.run, index)}-${slot}-${randomUUID()}`;
    await addNote(job.folder, "&" + JSON.stringify({ step: index, slot, at: relative(job.root, at) }));
    await move();
  });
  await sync(dirname(at));
  await sync(dirname(target)).catch(absent);
  if (same(await stateOf(at), expected)) return at;
  await restore(job, index, at);
  throw new Elsewhere();
}

type NewFile = Extract<Written, { type: "file" }>;

/** A new file with this content, ready to be put in place. */
async function make(at: string, folder: string, state: NewFile) {
  await rm(at, { force: true });
  await copyTo(at, state.sha256, own(join(folder, state.sha256)));
  await chmod(at, state.mode);
  await sync(at);
}

/**
 * Makes such a file beside the step's path, for a project on another volume,
 * under a name that nothing there has.
 */
async function makeBeside(job: Writing, index: number, state: NewFile) {
  const target = targetOf(job, index);
  for (let other = 0; ; other++) {
    const at = beside(target, job.run, index) + (other ? `.${other}` : "");
    try {
      await copyTo(at, state.sha256, own(join(job.folder, state.sha256)), async () => void (await noteMade(job, at)));
      await chmod(at, state.mode);
      await sync(at);
      return at;
    } catch (error) {
      if (codeOf(error) !== "EEXIST") throw error;
    }
  }
}

/**
 * Puts the new file at the step's path by a hard link, which is refused with
 * `EEXIST` if anything has appeared there.
 */
async function putNew(job: Writing, index: number, staged: string, state: NewFile) {
  const target = targetOf(job, index);
  let used = staged;
  const place = async () => {
    await inPlace(job, index);
    await link(used, target);
  };
  await place().catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "EXDEV") throw error;
    await inPlace(job, index);
    used = await makeBeside(job, index, state);
    await place();
  });
  await unlink(used);
  // The name has to be on disk before the write is noted, after which the old file is not put back.
  await sync(dirname(target));
}

/** Whether the tree's folder, and with `index` those above its step's path, are still the very ones. */
async function inPlace({ root, manifest, folders }: Writing, index?: number): Promise<void> {
  if (!(await sameTree(root, manifest))) throw new Moved();
  if (index === undefined) return;
  for (const name of parents(manifest.steps[index]!.path).slice(0, -1)) {
    const found = await identity(join(root, name)).catch(absent);
    if (!found?.directory || found.id !== folders[name]) throw new Moved();
  }
}

/** Writes one step, only while its path holds what it had. */
async function write(job: Writing, index: number): Promise<void> {
  const { root, folder } = job;
  const { path, before, after } = job.manifest.steps[index]!;
  const check = async () => {
    await inPlace(job);
    if (!same(await stateAt(root, job.folders, path), before)) throw new Elsewhere();
  };
  await check();
  const staged = join(folder, `next-${index}`);
  if (after.type === "file") {
    await make(staged, folder, after);
    for (const name of parents(path).slice(0, -1)) {
      const at = join(root, name);
      if (await identity(at).catch(absent)) {
        // One that appeared since the writing was prepared is held to from here on.
        job.folders[name] ||= (await noteMade(job, at, "#")).id;
        continue;
      }
      // One that was there and is gone was removed by someone else.
      if (job.folders[name]) throw new Elsewhere();
      await mkdir(at, { mode: 0o755 });
      await sync(dirname(at));
      job.folders[name] = (await noteMade(job, at)).id;
    }
  }
  await note(folder, index, "+");
  try {
    await check();
    if (before.type !== "missing") await moveAside(job, index, "old", before);
    if (after.type === "file") await putNew(job, index, staged, after);
  } catch (error) {
    // Either way nothing of ours is at the path. Where a folder was exchanged the step stays
    // noted: its file may have been moved out beside the path, and gone along with that folder.
    const appeared = codeOf(error) === "EEXIST";
    if (appeared || (error instanceof Elsewhere && !(error instanceof Moved))) await note(folder, index, "-");
    throw appeared ? new Elsewhere() : error;
  }
  await note(folder, index, "=");
}

/** Takes one noted step back, returning the very file it moved aside. */
async function unwrite(job: Writing, index: number): Promise<void> {
  const { path, before, after } = job.manifest.steps[index]!;
  const target = targetOf(job, index);
  await inPlace(job);
  const now = await stateAt(job.root, job.folders, path);
  const old = await aside(job, index, "old");
  /** Removes what was written, which is looked at first like what it replaced. */
  const withdraw = () => moveAside(job, index, "gone", after);
  if (old && now.type === "missing") {
    await note(job.folder, index, "~");
    await restore(job, index, old);
  } else if (old && after.type !== "missing" && same(now, after)) {
    await note(job.folder, index, "~");
    const gone = await withdraw();
    await restore(job, index, old);
    await rm(gone);
  } else if (old) {
    if (!same(now, before) || !same(await stateOf(old), before)) throw new Elsewhere();
    await removeSpare(old, target);
  } else if (same(now, before)) {
    return;
  } else if (!same(now, after)) {
    throw new Elsewhere();
  } else if (before.type === "missing") {
    await note(job.folder, index, "~");
    await rm(await withdraw());
  }
  // Else nothing was moved from there, so what it holds is not ours to remove.
}

/**
 * Removes what a write left on the way: only a file that is the very one noted,
 * and the copies in the host's own folder, one of which may still be a second
 * name of a file that was put in place. What was moved aside stays.
 */
async function clear({ root, folder, manifest }: Writing): Promise<void> {
  for (const index of manifest.steps.keys()) await rm(join(folder, `next-${index}`), { force: true });
  for (const { at, id, directory } of await made(folder)) {
    if (directory) continue;
    const path = join(root, at);
    if ((await identity(path).catch(absent))?.id === id) await rm(path, { force: true });
  }
}

/**
 * Removes the files moved aside, each only while it holds what was moved. False,
 * leaving it, where one has been written into since.
 */
async function discard(job: Writing): Promise<boolean> {
  let all = true;
  for (const [index, { before, after }] of job.manifest.steps.entries()) {
    for (const [slot, state] of [["old", before], ["gone", after]] as const) {
      const at = await aside(job, index, slot);
      if (!at) continue;
      if (same(await stateOf(at), state)) await rm(at);
      else all = false;
    }
  }
  return all;
}

/**
 * Puts right a step that was cut short between two calls: a second name left by
 * putting a file back, and a path left without the file that belongs there.
 */
async function settle(job: Writing): Promise<void> {
  await inPlace(job);
  const taken = await marks(job.folder);
  for (const [index, { path, before, after }] of job.manifest.steps.entries()) {
    const target = targetOf(job, index);
    const old = await aside(job, index, "old");
    const gone = await aside(job, index, "gone");
    // Nothing was moved for it, and its path may by now be one that cannot be looked at.
    if (!old && !gone) continue;
    const there = await identity(target).catch(absent);
    if (there) {
      for (const at of [old, gone]) if (at && (await identity(at)).id === there.id) await removeSpare(at, target);
    } else if ((await stateAt(job.root, job.folders, path)).type === "missing") {
      // An edit saved just before the move is where it came from again.
      if (gone && !same(await stateOf(gone), after)) await restore(job, index, gone);
      else if (old && (!same(await stateOf(old), before) ||
          (after.type !== "missing" && ["+", "~"].includes(taken.get(index) ?? "")))) {
        await restore(job, index, old);
      }
    }
  }
}

/** Whether the paths with nothing to write, and the files moved aside, are as they were compared. */
async function undisturbed(job: Writing): Promise<boolean> {
  for (const { path, state } of job.manifest.kept) {
    if (!unchanged(await stateAt(job.root, job.folders, path), state)) return false;
  }
  for (const [index, { before }] of job.manifest.steps.entries()) {
    const old = await aside(job, index, "old");
    if (old && !same(await stateOf(old), before)) return false;
  }
  return true;
}

/**
 * How the whole change stands. `closed`: the folder or a noted path holds what is
 * neither here nor there. `resumable`: every path can still be taken to its end.
 */
async function survey(job: Writing): Promise<"in" | "resumable" | "disturbed" | "closed"> {
  if (!(await sameTree(job.root, job.manifest))) return "closed";
  const taken = await marks(job.folder);
  let whole = true;
  let known = true;
  for (const [index, { path, before, after }] of job.manifest.steps.entries()) {
    const now = await stateAt(job.root, job.folders, path);
    if (same(now, after)) continue;
    whole = false;
    if (same(now, before)) continue;
    if (taken.has(index)) return "closed";
    known = false;
  }
  if (!(await undisturbed(job))) return "disturbed";
  return whole ? "in" : known ? "resumable" : "disturbed";
}

/** Takes the noted steps back, the last first. Throws `Elsewhere` where one cannot be. */
async function takeBack(job: Writing): Promise<void> {
  const { root, folder } = job;
  await inPlace(job);
  await clear(job);
  const taken = await marks(folder);
  for (const index of [...taken.keys()].sort((a, b) => b - a)) await unwrite(job, index);
  await clear(job);
  // A step given up may still hold the file it moved, with nothing left in its place.
  for (const [index, { path }] of job.manifest.steps.entries()) {
    const old = taken.has(index) ? undefined : await aside(job, index, "old");
    if (!old) continue;
    const now = await stateAt(root, job.folders, path);
    // Another folder, or no file, is where it was: it cannot be told to be superseded.
    if (now.type === "other") throw new Elsewhere();
    if (now.type === "missing") await restore(job, index, old);
  }
  // Folders that were made here, deepest first, if nothing else is in them.
  for (const { at, id, directory } of (await made(folder)).sort((a, b) => b.at.length - a.at.length)) {
    if (!directory) continue;
    const path = join(root, at);
    if ((await identity(path).catch(absent))?.id !== id) continue;
    await rmdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOTEMPTY") absent(error);
    });
  }
}

/**
 * Puts a finished change on disk, and says whether all of it is still there
 * afterwards. The copies are given up on the strength of this, so every folder
 * on the way has to be there and be the one written in.
 */
async function lasts(job: Writing): Promise<boolean> {
  const { root, manifest } = job;
  const names = new Set(manifest.steps.flatMap(({ path }) => parents(path).slice(0, -1)));
  // One that came with the very file in it, so that nothing was written, is held to from here.
  for (const name of names) {
    if (job.folders[name] || !(await identity(join(root, name)).catch(absent))?.directory) continue;
    job.folders[name] = (await noteMade(job, join(root, name), "#")).id;
  }
  try {
    for (const folder of [root, ...[...names].map((name) => join(root, name))]) await sync(folder);
    for (const index of manifest.steps.keys()) await inPlace(job, index);
  } catch (error) {
    if (!(error instanceof Moved) && !["ENOENT", "ENOTDIR", "ELOOP"].includes(codeOf(error))) throw error;
    return false;
  }
  return (await survey(job)) === "in";
}

/**
 * Puts a taken-back change on disk: the folders of the steps still noted, and
 * what is left above a folder that was made here and is gone. No other folder
 * was changed, and one may by now be what cannot be synced at all.
 */
async function syncTakenBack(job: Writing): Promise<void> {
  const { root, folder, manifest, folders } = job;
  await inPlace(job);
  const above = (path: string) => parents(path).at(-2) ?? "";
  const there = (name: string) => identity(join(root, name)).catch(absent);
  const altered = new Set([...(await marks(folder)).keys()].map((index) => above(manifest.steps[index]!.path)));
  for (const { at, directory } of await made(folder)) {
    if (directory && !(await there(at))) altered.add(above(at));
  }
  for (let name of altered) {
    // What went with a folder is recorded by the nearest one that is left.
    while (name && !(await there(name))) name = above(name);
    if (name) {
      const found = await there(name);
      if (!found?.directory || found.id !== folders[name]) throw new Moved();
    }
    await sync(join(root, name));
  }
}

/** What was kept for writing a run, or nothing when it is gone or damaged, not merely unreadable just now. */
async function writingOf(root: string, run: string, taken: Snapshot): Promise<Writing | undefined> {
  const folder = applyFolder(taken);
  let manifest: Manifest;
  try {
    manifest = JSON.parse(await readFile(join(folder, "steps.json"), "utf8")) as Manifest;
  } catch (error) {
    if (!(error instanceof SyntaxError)) absent(error as NodeJS.ErrnoException);
    return undefined;
  }
  const folders = Object.fromEntries([...(await noted<Made>(folder, "#")), ...(await made(folder))]
    .filter((found) => found.directory).map(({ at, id }) => [at, id]));
  return { root, run, folder, manifest, folders: { ...manifest.folders, ...folders } };
}

const applying = (state: Readonly<TeamState>, run: string) => state.applications?.find((found) => found.run === run);

const change = (share: string, run: string, to: Partial<Application>) =>
  transact(share, (state) => void Object.assign(applying(state, run) ?? {}, to));

const forget = (state: TeamState, run: string) => {
  state.applications = state.applications?.filter((found) => found.run !== run);
};

/**
 * Removes the copies of a run whose changes are all in the project. They stay
 * when a file among them has been written into since it was moved aside.
 */
async function release(share: string, run: string): Promise<void> {
  const { taken, root } = await transact(share, (state) => ({
    taken: structuredClone(state.runs?.find((r) => r.id === run)?.snapshot),
    root: applying(state, run)?.root,
  }));
  const job = taken && root ? await writingOf(root, run, taken) : undefined;
  const spare = !!job && !(await discard(job));
  if (spare) console.error("A replaced file was written into afterwards, so this run's copies are kept.");
  if (taken && !spare) await releaseSnapshot(taken);
  await transact(share, (state) => {
    const found = state.runs?.find((r) => r.id === run);
    if (found && !spare) {
      delete found.snapshot;
      found.collected = false;
    }
    forget(state, run);
  });
}

/** Records, in one step, that the changes are in and that the history is owed it. */
async function finish(share: string, run: string, { files, steps, kept }: Manifest): Promise<void> {
  await transact(share, (state) => {
    const found = applying(state, run)!;
    found.phase = "done";
    delete found.undo;
    const author = state.runs?.find((item) => item.id === run);
    if (author) author.applied = [
      ...steps.map(({ path, after }): [string, string] => [path, fileVersion(after)]),
      ...kept.map(({ path, state }): [string, string] => [path, fileVersion(state)]),
    ];
    const revision = decide(state, run, "applied");
    owe(state, `host-${run}-${revision}`, 0, [{
      type: "file",
      body: {
        of: "change", tree: found.tree, change: run, run, revision, state: "applied",
        files: files.slice(0, shownLimit),
      },
    }]);
  });
  await release(share, run);
}

export type Advanced = "done" | "dropped" | "blocked";

/**
 * Brings one application to rest, from wherever it is, for a caller that is
 * writing its tree. `dropped`: the tree holds nothing of it, and the run is
 * still queued. Throws when the disk refuses; the record then says how far it
 * got, and calling this again goes on from there.
 */
export async function advance(share: string, run: string): Promise<Advanced> {
  const found = await transact(share, (state) => {
    const application = applying(state, run);
    const snapshot = state.runs?.find((r) => r.id === run)?.snapshot;
    return application && structuredClone({ application, snapshot });
  });
  if (!found) return "dropped";
  const { application: { phase, root, undo }, snapshot } = found;
  if (phase === "done") {
    await release(share, run);
    return "done";
  }
  const drop = async () => {
    await transact(share, (state) => forget(state, run));
    if (snapshot) await rm(applyFolder(snapshot), { recursive: true, force: true });
    return "dropped" as const;
  };
  if (phase === "prepared") return drop();
  const block = async () => {
    await change(share, run, { phase: "blocked" });
    return "blocked" as const;
  };

  const job = await writingOf(root, run, snapshot!);
  if (!job) return block();
  const { steps } = job.manifest;
  const done = async () => {
    if (!(await lasts(job))) return block();
    await finish(share, run, job.manifest);
    return "done" as const;
  };
  try {
    if (!(await sameTree(root, job.manifest))) return block();
    await clear(job);
    await settle(job);
  } catch (error) {
    if (error instanceof Elsewhere) return block();
    throw error;
  }

  let refused: unknown;
  let stands = await survey(job);
  if (stands === "resumable" && !undo) {
    try {
      for (const [index, { path, after }] of steps.entries()) {
        if (!same(await stateAt(root, job.folders, path), after)) await write(job, index);
      }
      // Outside of what is taken back: a save that fails says nothing about the tree.
      stands = await survey(job);
    } catch (error) {
      if (error instanceof Moved) return block();
      if (!(error instanceof Elsewhere)) refused = error;
      stands = "disturbed";
    }
  }
  if (stands === "in") return done();
  // A written path holds something else, or the folder is another one.
  if (stands === "closed") return block();
  // Said before anything is taken back, so that a restart goes on taking it back.
  await change(share, run, { phase: "writing", undo: true });
  try {
    await takeBack(job);
    await syncTakenBack(job);
  } catch (error) {
    if (error instanceof Elsewhere) return block();
    throw error;
  }
  if (!(await discard(job))) return block();
  await drop();
  if (refused) throw refused;
  return "dropped";
}

/** Every share that has something going into `tree`, and whether all of them could be asked. */
async function applicationsOf(tree: string) {
  const found: { share: string; application: Application }[] = [];
  let asked = true;
  for (const share of await recordedShares()) {
    try {
      const own = await transact(share, (state) => structuredClone(state.applications?.filter((a) => a.tree === tree)));
      for (const application of own ?? []) found.push({ share, application });
    } catch (error) {
      console.error("A shared project's record could not be read:", error);
      asked = false;
    }
  }
  return { found, asked };
}

/**
 * Finishes or takes back whatever was going into a tree. `blocked` while the
 * tree still cannot be read, which lasts until the files that were changed
 * elsewhere again hold what they had or what was to be written, and while it
 * cannot be told whether anything is.
 */
export async function recover(tree: string): Promise<"ready" | "blocked"> {
  const { found, asked } = await applicationsOf(tree);
  let result: "ready" | "blocked" = asked ? "ready" : "blocked";
  for (const { share, application } of found) {
    const rest = await writing(application.root, () => advance(share, application.run)).catch((error: unknown) => {
      console.error("A shared project's files could not be brought to rest:", error);
      return "blocked" as const;
    });
    if (rest === "blocked") result = "blocked";
  }
  return result;
}
