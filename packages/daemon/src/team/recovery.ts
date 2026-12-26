/**
 * Writing a decided change into its tree, and finishing or taking back one that
 * was cut short. Beside the run's copies are kept what each path had and what it
 * is to have, and a note of each path before it is touched.
 *
 * A path is written only while it holds what it had. It is put back only when it
 * was noted and holds what was written. So a change made elsewhere is never
 * written over: before a noted path it stops everything and closes the folder,
 * anywhere else it makes what was written come out again.
 */
import { chmod, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, rmdir, symlink, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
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
/** A file of ours that had to be made beside the one it replaces. */
const beside = (target: string, run: string, step: number) => join(dirname(target), `.gomsoon-apply-${run}-${step}`);

const identity = async (path: string) => {
  const found = await lstat(path, { bigint: true });
  return { directory: found.isDirectory(), id: `${found.dev}:${found.ino}` };
};

const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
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
const sameTree = (root: string, manifest: Manifest) => identity(root).then(
  (found) => found.directory && found.id === `${manifest.dev}:${manifest.ino}`, () => false,
);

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
      const found = await identity(join(root, name)).catch(missing);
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

/** The steps that were about to be taken, and so may have been. */
async function noted(folder: string): Promise<Set<number>> {
  const text = await readFile(join(folder, "progress"), "utf8").catch((error: NodeJS.ErrnoException) => {
    missing(error);
    return "";
  });
  const found = new Set<number>();
  // A line without its end was never acted on.
  for (const line of text.split("\n").slice(0, -1)) {
    const entry = /^([+-])(\d+)$/.exec(line);
    if (entry) found[entry[1] === "+" ? "add" : "delete"](Number(entry[2]));
  }
  return found;
}

async function note(folder: string, step: number, taken: boolean): Promise<void> {
  const handle = await open(join(folder, "progress"), "a", 0o600);
  try {
    await handle.writeFile(`\n${taken ? "+" : "-"}${step}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  // The first note makes the file, whose name has to last as long as the write.
  await sync(folder);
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

/** A new file or link with this content, ready to be moved into place. */
async function make(at: string, folder: string, state: LiveState & { type: "file" | "link" }) {
  await rm(at, { force: true });
  if (state.type === "link") return symlink(state.original, at);
  await copyTo(at, state.sha256, own(join(folder, state.sha256)));
  await chmod(at, state.mode);
  await sync(at);
}

/**
 * Makes one path go from one state to the other, only while it holds the first.
 * `forward` notes the step before the tree is touched.
 */
async function replace(
  { root, run, folder, manifest, folders }: Writing, index: number, from: LiveState, to: LiveState, forward: boolean,
): Promise<void> {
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
      if (await lstat(at).then(() => true, () => false)) continue;
      // One that was there and is gone was removed by someone else.
      if (manifest.folders[name]) throw new Elsewhere();
      await mkdir(at, { mode: 0o755 });
      await sync(dirname(at));
    }
  }
  if (forward) await note(folder, index, true);
  try {
    await check();
  } catch (error) {
    if (forward) await note(folder, index, false);
    throw error;
  }
  if (to.type === "missing") await unlink(target);
  else {
    await rename(staged, target).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EXDEV") throw error;
      // The host's own folder is on another volume than the project.
      const near = beside(target, run, index);
      await make(near, folder, to);
      await check();
      await rename(near, target);
    });
  }
  await sync(dirname(target));
}

/** Takes the noted steps back, the last first. Throws `Elsewhere` where one cannot be. */
async function takeBack(job: Writing, taken: Set<number>): Promise<void> {
  const { root, manifest } = job;
  for (const index of [...taken].sort((a, b) => b - a)) {
    const { path, before, after } = manifest.steps[index]!;
    const now = await stateAt(root, job.folders, path);
    if (same(now, before)) continue;
    await replace(job, index, after, before, false);
  }
  // Folders that were made for what is gone again, deepest first, if nothing else is in them.
  const made = new Set(manifest.steps.flatMap(({ path, after }) => after.type === "missing" ? []
    : parents(path).slice(0, -1).filter((name) => !manifest.folders[name])));
  for (const name of [...made].sort((a, b) => b.length - a.length)) {
    await rmdir(join(root, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY" && error.code !== "ENOTDIR") throw error;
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
  const manifest = await readFile(join(folder, "steps.json"), "utf8")
    .then((text) => JSON.parse(text) as Manifest, () => undefined);
  if (!manifest || !(await sameTree(root, manifest))) return block();
  const job: Writing = { root, run, folder, manifest, folders: phase === "blocked" ? {} : manifest.folders };
  for (const [index, { path }] of manifest.steps.entries()) {
    await rm(beside(join(root, path), run, index), { force: true }).catch((error: NodeJS.ErrnoException) => {
      // Its folder is a file now, so nothing of ours is in it.
      if (error.code !== "ENOTDIR") throw error;
    });
  }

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
