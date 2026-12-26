/**
 * Writing a decided change into its tree, and finishing or taking back one that
 * was cut short. Beside the run's copies are kept what each path had and what it
 * is to have, and a note of each path before it is touched.
 *
 * A path is written only while it holds what it had. It is put back only when it
 * was noted and holds what was written. A change made elsewhere at a noted path
 * closes the folder; anywhere else it makes what was written come out again. Of
 * what else is in the tree, only the very files and folders noted as made here
 * are removed.
 *
 * A new file or link is put in place so that it cannot write over one that has
 * appeared. The system has no such guard for replacing or removing a file: an
 * edit made between the last look and that one call is lost, as is one a program
 * goes on to write into a file that has been replaced. On a volume without hard
 * links a new file is renamed into place, which has the same gap.
 */
import {
  chmod, link, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, rmdir, symlink, unlink,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { decide } from "./conflicts.js";
import { writing } from "./files.js";
import { contentPath, copyTo, own, read, type LiveState, type ReadyPlan } from "./merge.js";
import { owe, recordedShares, save, transact, type Application, type TeamState } from "./journal.js";
import { folded, parents, releaseSnapshot, type FileChange, type Snapshot } from "./snapshot.js";

export { readable } from "./files.js";

interface Step {
  path: string;
  before: LiveState;
  after: LiveState;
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
  /** The folders above the steps that were there, each by which one it was. */
  folders: Record<string, string>;
}

/** What a path holds now. `alias`: only another spelling of it. `other`: nothing a step knows of. */
type Found = LiveState | { type: "alias" | "other" };

/** A change made elsewhere stands where a step would write. */
class Elsewhere extends Error {}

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
  const found = await lstat(above);
  if (found.isSymbolicLink()) return { type: "link", original: await readlink(above) };
  // A file with another name elsewhere is not only the tree's.
  if (!found.isFile() || found.nlink > 1) return { type: "other" };
  const handle = await own(above)();
  try {
    return { type: "file", mode: found.mode & 0o777, sha256: (await read(handle)).sha256 };
  } finally {
    await handle.close();
  }
}

/** Whether the tree is still the folder the application was prepared for. */
async function sameTree(root: string, manifest: Manifest): Promise<boolean> {
  const found = await identity(root).catch(absent);
  return !!found?.directory && found.id === `${manifest.dev}:${manifest.ino}`;
}

/**
 * Keeps what will be written and what is there now, before anything is written.
 * False when the tree is no longer as the plan expects it.
 */
export async function prepareApplication(plan: ReadyPlan, taken: Snapshot, root: string): Promise<boolean> {
  const folder = applyFolder(taken);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { mode: 0o700 });
  const manifest: Manifest = { version: 1, dev: plan.dev, ino: plan.ino, files: plan.files, steps: [], folders: {} };
  if (!(await sameTree(root, manifest))) return false;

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
    // Where nothing is to be there or be written, the name may be there in another spelling.
    if (!same(found, expect) && !(found.type === "alias" && expect.type === "missing" && !write)) return false;
    if (!write) continue;
    if (expect.type === "file") await keep(expect.sha256, join(root, path));
    if (write.type === "file") await keep(write.sha256, contentPath(taken, write.sha256));
    const after: LiveState = write.type === "delete"
      ? { type: "missing" } : { type: "file", mode: write.mode, sha256: write.sha256 };
    manifest.steps.push({ path, before: expect, after });
  }
  manifest.steps.sort((a, b) => Number(b.after.type === "missing") - Number(a.after.type === "missing"));
  await save(join(folder, "steps.json"), JSON.stringify(manifest));
  await sync(dirname(folder));
  return true;
}

/** The whole lines of what was noted. One without its end was never acted on. */
async function notes(folder: string): Promise<string[]> {
  const text = await readFile(join(folder, "progress"), "utf8").catch(absent);
  return text?.split("\n").slice(0, -1) ?? [];
}

/** The steps that were about to be taken, and so may have been. */
async function noted(folder: string): Promise<Set<number>> {
  const found = new Set<number>();
  for (const line of await notes(folder)) {
    const entry = /^([+-])(\d+)$/.exec(line);
    if (entry) found[entry[1] === "+" ? "add" : "delete"](Number(entry[2]));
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
  /**
   * The folders that have to be the very ones they were. None once the tree has
   * been closed: whoever sorts it out may have made them anew.
   */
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

const note = (folder: string, step: number, taken: boolean) => addNote(folder, `${taken ? "+" : "-"}${step}`);

async function noteMade({ root, folder }: Writing, path: string): Promise<void> {
  const made: Made = { at: relative(root, path), ...(await identity(path)) };
  await addNote(folder, "@" + JSON.stringify(made));
}

/** Everything noted as made. A note that was cut short names nothing that was relied on. */
const made = async (folder: string): Promise<Made[]> => (await notes(folder)).flatMap((line) => {
  if (!line.startsWith("@")) return [];
  try {
    return [JSON.parse(line.slice(1)) as Made];
  } catch {
    return [];
  }
});

/** A new file or link with this content, ready to be moved into place. */
async function make(at: string, folder: string, state: LiveState & { type: "file" | "link" }) {
  await rm(at, { force: true });
  if (state.type === "link") return symlink(state.original, at);
  await copyTo(at, state.sha256, own(join(folder, state.sha256)));
  await chmod(at, state.mode);
  await sync(at);
}

/**
 * Makes such a file or link beside the step's path, for a project on another
 * volume, under a name that nothing there has.
 */
async function makeBeside(job: Writing, index: number, state: LiveState & { type: "file" | "link" }) {
  const target = join(job.root, job.manifest.steps[index]!.path);
  for (let other = 0; ; other++) {
    const at = beside(target, job.run, index) + (other ? `.${other}` : "");
    try {
      if (state.type === "link") {
        await symlink(state.original, at);
        await noteMade(job, at);
      } else {
        await copyTo(at, state.sha256, own(join(job.folder, state.sha256)), () => noteMade(job, at));
        await chmod(at, state.mode);
        await sync(at);
      }
      return at;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** What a volume that has no hard links answers. */
const unlinkable = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * Puts `at` at `target`. Where `target` holds nothing this is refused, with
 * `EEXIST`, if something has appeared there, which a rename would write over.
 */
async function place(at: string, target: string, from: LiveState, to: LiveState & { type: "file" | "link" }) {
  if (from.type !== "missing") return rename(at, target);
  if (to.type === "link") return symlink(to.original, target);
  try {
    await link(at, target);
  } catch (error) {
    if (!unlinkable.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    return rename(at, target);
  }
  await unlink(at);
}

/**
 * Makes one path go from one state to the other, only while it holds the first.
 * `forward` notes the step before the tree is touched.
 */
async function replace(job: Writing, index: number, from: LiveState, to: LiveState, forward: boolean): Promise<void> {
  const { root, folder, manifest, folders } = job;
  const { path } = manifest.steps[index]!;
  const target = join(root, path);
  const check = async () => {
    if (!same(await stateAt(root, folders, path), from)) throw new Elsewhere();
  };
  await check();
  const staged = join(folder, `next-${index}`);
  if (to.type !== "missing") {
    await make(staged, folder, to);
    for (const name of parents(path).slice(0, -1)) {
      const at = join(root, name);
      if (await identity(at).catch(absent)) continue;
      // One that was there and is gone was removed by someone else.
      if (manifest.folders[name]) throw new Elsewhere();
      await mkdir(at, { mode: 0o755 });
      await sync(dirname(at));
      await noteMade(job, at);
    }
  }
  if (forward) await note(folder, index, true);
  try {
    await check();
    if (to.type === "missing") await unlink(target);
    else {
      await place(staged, target, from, to).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== "EXDEV") throw error;
        // The host's own folder is on another volume than the project.
        const near = await makeBeside(job, index, to);
        await check();
        await place(near, target, from, to);
      });
    }
  } catch (error) {
    // Either way nothing of ours went to the path.
    const appeared = (error as NodeJS.ErrnoException).code === "EEXIST";
    if (forward && (appeared || error instanceof Elsewhere)) await note(folder, index, false);
    throw appeared ? new Elsewhere() : error;
  }
  await sync(dirname(target));
}

/**
 * Removes what a write left on the way: only a file that is the very one noted,
 * and the copies in the host's own folder, one of which may still be a second
 * name of a file that was put in place.
 */
async function clear({ root, folder, manifest }: Writing): Promise<void> {
  for (const index of manifest.steps.keys()) await rm(join(folder, `next-${index}`), { force: true });
  for (const { at, id, directory } of await made(folder)) {
    if (directory) continue;
    const path = join(root, at);
    if ((await identity(path).catch(absent))?.id === id) await rm(path, { force: true });
  }
}

/** Takes the noted steps back, the last first. Throws `Elsewhere` where one cannot be. */
async function takeBack(job: Writing, taken: Set<number>): Promise<void> {
  const { root, folder, manifest } = job;
  await clear(job);
  for (const index of [...taken].sort((a, b) => b - a)) {
    const { path, before, after } = manifest.steps[index]!;
    const now = await stateAt(root, job.folders, path);
    if (same(now, before)) continue;
    await replace(job, index, after, before, false);
  }
  await clear(job);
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

const applying = (state: Readonly<TeamState>, run: string) => state.applications?.find((found) => found.run === run);

const change = (share: string, run: string, to: Partial<Application>) =>
  transact(share, (state) => void Object.assign(applying(state, run) ?? {}, to));

const forget = (state: TeamState, run: string) => {
  state.applications = state.applications?.filter((found) => found.run !== run);
};

/** Removes the copies of a run whose changes are all in the project. */
async function release(share: string, run: string): Promise<void> {
  const taken = await transact(share, (state) => structuredClone(state.runs?.find((r) => r.id === run)?.snapshot));
  if (taken) await releaseSnapshot(taken);
  await transact(share, (state) => {
    const found = state.runs?.find((r) => r.id === run);
    if (found) {
      delete found.snapshot;
      found.collected = false;
    }
    forget(state, run);
  });
}

/** Records, in one step, that the changes are in and that the history is owed it. */
async function finish(share: string, run: string, files: FileChange[]): Promise<void> {
  await transact(share, (state) => {
    const found = applying(state, run)!;
    found.phase = "done";
    delete found.undo;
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

  const folder = applyFolder(snapshot!);
  let manifest: Manifest | undefined;
  try {
    manifest = JSON.parse(await readFile(join(folder, "steps.json"), "utf8")) as Manifest;
  } catch (error) {
    // Gone or damaged, not merely unreadable just now.
    if (!(error instanceof SyntaxError)) absent(error as NodeJS.ErrnoException);
  }
  if (!manifest || !(await sameTree(root, manifest))) return block();
  const job: Writing = { root, run, folder, manifest, folders: phase === "blocked" ? {} : manifest.folders };
  await clear(job);

  const now: Found[] = [];
  for (const { path } of manifest.steps) now.push(await stateAt(root, job.folders, path));
  if (manifest.steps.every(({ after }, at) => same(now[at]!, after))) {
    await finish(share, run, manifest.files);
    return "done";
  }
  const taken = await noted(folder);
  const known = manifest.steps.map(({ before, after }, at) => same(now[at]!, before) || same(now[at]!, after));
  // What was written and then changed can be neither finished over nor taken back.
  if ([...taken].some((index) => !known[index])) return block();

  let refused: unknown;
  if (!undo && known.every(Boolean)) {
    let written = false;
    try {
      for (const [index, { path, before, after }] of manifest.steps.entries()) {
        if (!same(await stateAt(root, job.folders, path), after)) await replace(job, index, before, after, true);
      }
      written = true;
    } catch (error) {
      if (!(error instanceof Elsewhere)) refused = error;
    }
    // Outside of what is taken back: a save that fails here says nothing about the tree.
    if (written) {
      await finish(share, run, manifest.files);
      return "done";
    }
  }
  // Said before anything is taken back, so that a restart goes on taking it back.
  await change(share, run, { phase: "writing", undo: true });
  try {
    await takeBack(job, await noted(folder));
  } catch (error) {
    if (error instanceof Elsewhere) return block();
    throw error;
  }
  await drop();
  if (refused) throw refused;
  return "dropped";
}

/** Every share that has something going into `tree`. */
async function applicationsOf(tree: string) {
  const found: { share: string; application: Application }[] = [];
  for (const share of await recordedShares()) {
    const own = await transact(share, (state) => structuredClone(state.applications?.filter((a) => a.tree === tree)))
      .catch(() => undefined);
    for (const application of own ?? []) found.push({ share, application });
  }
  return found;
}

/**
 * Finishes or takes back whatever was going into a tree. `blocked` while the
 * tree still cannot be read, which lasts until the files that were changed
 * elsewhere again hold what they had or what was to be written.
 */
export async function recover(tree: string): Promise<"ready" | "blocked"> {
  let result: "ready" | "blocked" = "ready";
  for (const { share, application } of await applicationsOf(tree)) {
    const rest = await writing(application.root, () => advance(share, application.run)).catch((error: unknown) => {
      console.error("A shared project's files could not be brought to rest:", error);
      return "blocked" as const;
    });
    if (rest === "blocked") result = "blocked";
  }
  return result;
}
