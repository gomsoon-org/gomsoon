/**
 * What a tree holds that may be shared, and why the rest may not. The owner's
 * preview, the copies for a run, the check of what it sends back and downloads
 * all go by this. Git's own answer says what it ignores; `.gomsoonignore` files
 * take away more; no file in the project can add anything back past these.
 */
import { lstat, mkdir, mkdtemp, readdir, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix, relative } from "node:path";
import { TeamPathSchema, type Actor } from "@gomsoon/protocol";
import { runGit } from "../git/run-git.js";
import { readRepositoryFile } from "../worktrees/repository-file.js";
import {
  fileScope, guarded, isProtected, privateStorage, reading, stillCurrent, tornFolders, treeView, within,
  type Stamp, type TreeView,
} from "./files.js";
import { TeamError, transact } from "./journal.js";
import { requireOwner } from "./roster.js";

export type Exclusion = "protected" | "ignored" | "outside" | "owner";

export type SharedEntry =
  | { type: "dir"; path: string; mode: number }
  | { type: "file"; path: string; stamp: Stamp }
  /** `target` is relative and leads to another shared entry; `original` is what the link says on the host. */
  | { type: "link"; path: string; target: string; original: string };

export interface Survey {
  /** Folders come before what they hold. */
  entries: SharedEntry[];
  /** A folder left out as a whole is listed once, without what it holds. */
  excluded: Map<string, Exclusion>;
  /** Names that cannot be written down, which are left out. */
  omitted: number;
  /**
   * Folders that git answers for on their own, `""` for the tree, each with what
   * it tracks, relative to that folder.
   */
  repositories: Map<string, Set<string>>;
  /** The `.gomsoonignore` files in force, by folder. */
  rules: Map<string, string>;
  /** The name each of them goes by on disk. */
  ruleNames: Map<string, string>;
}

const rulesName = ".gomsoonignore";
/** Whether a name is a rules file's, in whatever letters it is spelled. */
export const isRulesFile = (name: string) => name.toLowerCase() === rulesName;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const list = (output: string) => output.split("\0").filter(Boolean);

/**
 * Git may run as long as it needs and say as much as it has: both limits that
 * could be set here would end it from outside.
 */
export const git = (cwd: string, args: string[], input?: string, env?: Record<string, string>) =>
  runGit(cwd, args, Infinity, env, { timeoutMs: 0, input });

const exists = (path: string) => lstat(path).then(() => true, () => false);

/** Whether git has anything to say about this folder. */
async function inRepository(folder: string): Promise<boolean> {
  for (let at = folder; ; at = dirname(at)) {
    if (await exists(join(at, ".git"))) return true;
    if (at === dirname(at)) return false;
  }
}

/**
 * Whether a folder is one git keeps its records in, whatever it is called: a
 * bare repository, or the folder behind a `.git` file. Ordinary files that only
 * carry the same names are not.
 */
export async function isGitFolder(folder: string): Promise<boolean> {
  const head = join(folder, "HEAD");
  const info = await lstat(head).catch(() => undefined);
  if (!info || info.isDirectory()) return false;
  const kind = (name: string) => stat(join(folder, name)).catch(() => undefined);
  if (!(await kind("commondir"))?.isFile()) {
    if (!(await kind("objects"))?.isDirectory() || !(await kind("refs"))?.isDirectory()) return false;
  }
  // What cannot be read is taken to be git's.
  const points = info.isSymbolicLink()
    ? await readlink(head).catch(() => "refs/")
    : await readRepositoryFile(folder, "HEAD").catch(() => "ref:");
  return /^(ref:|refs\/|[0-9a-f]{40}([0-9a-f]{24})?\s*$)/.test(points ?? "");
}

/** Whether a folder is, or lies inside, git's records. */
export async function insideGit(folder: string): Promise<boolean> {
  for (let at = folder; ; at = dirname(at)) {
    if (basename(at).toLowerCase() === ".git" || (await isGitFolder(at))) return true;
    if (at === dirname(at)) return false;
  }
}

/** Whether `above` is `folder` or holds it, however either is spelled. */
async function holds(above: string, folder: string): Promise<boolean> {
  const wanted = await lstat(above);
  for (let at = folder; ; at = dirname(at)) {
    const found = await lstat(at);
    if (found.dev === wanted.dev && found.ino === wanted.ino) return true;
    if (at === dirname(at)) return false;
  }
}

/**
 * What git says of `folder`, relative to it: what it ignores without tracking,
 * what it tracks and which folders are submodules. Nothing when git cannot
 * answer for this folder. A nested repository has to be its own top.
 */
async function askGit(folder: string, nested: boolean) {
  const found = await git(folder, ["rev-parse", "--show-toplevel"]);
  const top = found.stdout.replace(/\n$/, "");
  if (found.exitCode !== 0 || !top) return;
  // A repository set to work elsewhere would answer about other files.
  if (!(await holds(top, folder)) || (nested && !(await holds(folder, top)))) return;
  const ignored = await git(folder, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
  const index = await git(folder, ["ls-files", "-z", "--stage"]);
  if (ignored.exitCode !== 0 || index.exitCode !== 0) return;
  // Git writes names composed, whatever form the disk holds them in.
  const tracked = new Set<string>();
  const submodules = new Set<string>();
  for (const line of list(index.stdout)) {
    const path = line.slice(line.indexOf("\t") + 1).normalize("NFC");
    tracked.add(path);
    if (line.startsWith("160000 ")) submodules.add(path);
  }
  return {
    ignored: new Set(list(ignored.stdout).map((path) => path.replace(/\/$/, "").normalize("NFC"))),
    tracked,
    submodules,
  };
}

/**
 * Which of `paths` the rules files take away, judged by git's own pattern rules
 * on an empty private stand-in for the tree.
 */
export async function ruledOut(
  storage: string, rules: ReadonlyMap<string, string>, paths: { path: string; folder: boolean }[],
): Promise<Set<string>> {
  if (!rules.size || !paths.length) return new Set();
  const stand = await mkdtemp(join(storage, "rules-"));
  try {
    if ((await git(stand, ["init", "-q", "--template="])).exitCode !== 0) throw new TeamError("failed");
    for (const [folder, text] of rules) {
      await mkdir(join(stand, folder), { recursive: true });
      await writeFile(join(stand, folder, ".gitignore"), text.normalize("NFC"));
    }
    // Git tells a folder from a file by looking. Asked with a closing slash
    // instead, `notes/*` would also take `notes/` and all that is let back in.
    for (const { path, folder } of paths) {
      if (folder) await mkdir(join(stand, path.normalize("NFC")), { recursive: true });
    }
    const asked = paths.map(({ path }) => "./" + path.normalize("NFC"));
    const answer = await git(stand, [
      "-c", "core.excludesFile=/dev/null", "-c", "core.ignorecase=true",
      "check-ignore", "--no-index", "-z", "--stdin",
    ], asked.map((path) => path + "\0").join(""));
    if (answer.exitCode !== 0 && answer.exitCode !== 1) throw new TeamError("failed");
    const matched = new Set(list(answer.stdout));
    return new Set(paths.filter((_, at) => matched.has(asked[at]!)).map(({ path }) => path));
  } finally {
    await rm(stand, { recursive: true, force: true });
  }
}

interface Folder {
  path: string;
  ignored: boolean;
  /** The repository whose rules apply here. */
  repository?: { path: string; ignored: Set<string>; submodules: Set<string> };
}

/** A path as a repository names it. */
export const inRepositoryTerms = (repository: string, path: string) =>
  (repository ? path.slice(repository.length + 1) : path).normalize("NFC");

/** The names in a folder that stayed the same real folder while it was read. */
async function namesIn(path: string): Promise<Buffer[]> {
  const before = await lstat(path, { bigint: true });
  const names = await readdir(path, { encoding: "buffer" });
  const after = await lstat(path, { bigint: true });
  if (!before.isDirectory() || !after.isDirectory() || before.ino !== after.ino) throw new TeamError("stale");
  return names;
}

export async function survey({ root, storage, grants }: TreeView): Promise<Survey> {
  const result: Survey = {
    entries: [], excluded: new Map(), omitted: 0, repositories: new Map(), rules: new Map(), ruleNames: new Map(),
  };
  const { entries, excluded, rules } = result;
  const links: { path: string; ignored: boolean }[] = [];
  const grantedBelow = (folder: string) => [...grants].some((path) => path.startsWith(folder + "/"));
  const atTop = await inRepository(root);
  const torn = tornFolders();

  let level: Folder[] = [{ path: "", ignored: false }];
  // One level at a time, so that the rules files above a name are all known.
  while (level.length) {
    const found: { path: string; folder: Folder; info: Awaited<ReturnType<typeof stampOf>> }[] = [];
    for (const folder of level) {
      const full = join(root, folder.path);
      // A folder with part of a change can have been moved to where this goes.
      if (torn.size) {
        const found = await lstat(full, { bigint: true });
        if (torn.has(`${found.dev}:${found.ino}`)) throw new TeamError("unavailable");
      }
      const raw = await namesIn(full);
      const names = raw.map((name) => name.toString("utf8"));
      // A repository without a work tree holds history, which is not shared.
      if (names.includes("HEAD") && (await isGitFolder(full))) {
        if (!folder.path) throw new TeamError("unsupported");
        excluded.set(folder.path, "protected");
        continue;
      }
      const own = folder.path !== "" && names.some((name) => name.toLowerCase() === ".git");
      if (folder.path ? own : atTop) {
        const answer = await askGit(full, own);
        if (!answer) {
          if (!folder.path) throw new TeamError("failed");
          excluded.set(folder.path, "protected");
          continue;
        }
        folder.repository = { path: folder.path, ignored: answer.ignored, submodules: answer.submodules };
        result.repositories.set(folder.path, answer.tracked);
      } else if (folder.repository?.submodules.has(inRepositoryTerms(folder.repository.path, folder.path))) {
        // Git answers for nothing inside a submodule that is not checked out.
        excluded.set(folder.path, "protected");
        continue;
      }
      if (folder.path) entries.push({ type: "dir", path: folder.path, mode: Number((await lstat(full)).mode) & 0o777 });

      // A volume that tells case apart can hold two spellings, and which is meant
      // is not to be guessed: nothing is shared by either.
      if (names.filter(isRulesFile).length > 1) throw new TeamError("unsupported");

      for (const bytes of raw) {
        let name: string;
        try {
          name = utf8.decode(bytes);
        } catch {
          result.omitted++;
          continue;
        }
        const path = folder.path ? folder.path + "/" + name : name;
        if (!TeamPathSchema.safeParse(path).success) {
          result.omitted++;
          continue;
        }
        if (isProtected(path)) {
          excluded.set(path, "protected");
          continue;
        }
        if (isRulesFile(name)) {
          const text = await readRepositoryFile(full, name).catch((error: Error) => {
            throw new TeamError("failed", { cause: error });
          });
          if (text !== undefined) {
            rules.set(folder.path, text);
            result.ruleNames.set(folder.path, name);
          }
        }
        found.push({ path, folder, info: await stampOf(join(root, path)) });
      }
    }

    const taken = await ruledOut(storage, rules, found.map(({ path, info }) => ({ path, folder: info.isDirectory() })));
    level = [];
    for (const { path, folder, info } of found) {
      const repository = folder.repository;
      const ignored = folder.ignored || !!repository &&
        (repository.ignored.has(".") || repository.ignored.has(inRepositoryTerms(repository.path, path)));
      const mode = Number(info.mode);
      if (taken.has(path)) excluded.set(path, "owner");
      else if (info.isDirectory()) {
        // One that cannot be listed or entered shares nothing.
        if ((mode & 0o500) !== 0o500) excluded.set(path, "protected");
        else if (ignored && !grantedBelow(path)) excluded.set(path, "ignored");
        else level.push({ path, ignored, repository });
      } else if (info.isSymbolicLink()) links.push({ path, ignored });
      // Devices, pipes, special modes and files that cannot be read.
      else if (!info.isFile() || mode & 0o7000 || !(mode & 0o400)) excluded.set(path, "protected");
      // Another name of the same file can be anywhere on the disk.
      else if (info.nlink > 1n) excluded.set(path, "outside");
      else if (fileScope(path, ignored, grants.has(path)) === "exclude") excluded.set(path, "ignored");
      else entries.push({ type: "file", path, stamp: info });
    }
  }

  const shared = new Set(entries.map((entry) => entry.path));
  const reasonAt = (path: string) => {
    for (let at = path; at !== "."; at = posix.dirname(at)) {
      const reason = excluded.get(at);
      if (reason) return reason;
    }
    return undefined;
  };
  for (const { path, ignored } of links) {
    const full = join(root, path);
    const real = await realpath(full).catch(() => undefined);
    if (ignored && !grants.has(path)) excluded.set(path, "ignored");
    else if (!real || !within(root, real)) excluded.set(path, "outside");
    else {
      const to = relative(root, real);
      const target = posix.relative(posix.dirname(path), to);
      if (!shared.has(to) || !target) excluded.set(path, reasonAt(to || ".") ?? "protected");
      else {
        let original: string;
        try {
          original = utf8.decode(await readlink(full, { encoding: "buffer" }));
        } catch (error) {
          throw new TeamError("stale", { cause: error });
        }
        entries.push({ type: "link", path, target, original });
      }
    }
  }
  return result;
}

async function stampOf(path: string) {
  return lstat(path, { bigint: true }).catch((error: Error) => {
    throw new TeamError("stale", { cause: error });
  });
}

const shared = (found: Survey) =>
  found.entries.filter((entry) => entry.type !== "dir").map((entry) => entry.path).sort();

/** The files and links of a tree that are shared, for anyone with access. */
export function listAllowed(actor: Actor, tree: string): Promise<string[]> {
  return guarded(async () => {
    const view = await treeView(actor, tree);
    const found = await reading(view.root, () => survey(view));
    stillCurrent(actor, view);
    return shared(found);
  });
}

// What one preview response can carry.
const previewLimit = 10_000;

/** Every file of a surveyed tree, shared or not. */
function listing(found: Survey): { path: string; excluded: Exclusion | null }[] {
  return [
    ...shared(found).map((path) => ({ path, excluded: null })),
    ...[...found.excluded].map(([path, excluded]) => ({ path, excluded })),
  ].sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** For the owner alone: what is shared, what is not and why. */
export function previewFiles(owner: Actor, tree: string): Promise<{
  policy: number;
  files: { path: string; excluded: Exclusion | null }[];
  omitted: number;
}> {
  return guarded(async () => {
    await transact(owner.share, (state) => requireOwner(state, owner));
    const view = await treeView(owner, tree);
    const found = await reading(view.root, () => survey(view));
    const files = listing(found);
    stillCurrent(owner, view);
    return {
      policy: view.policy,
      files: files.slice(0, previewLimit),
      omitted: found.omitted + Math.max(0, files.length - previewLimit),
    };
  });
}

/**
 * The same list before a project is shared, when there is no record to ask and
 * nothing has been let through. Only the host itself calls this, with a folder
 * from its own records.
 */
export function surveyFolder(project: string, tree: string, folder: string, storage: string): Promise<{
  dev: string;
  ino: string;
  birth: string;
  files: { path: string; excluded: Exclusion | null }[];
  omitted: number;
}> {
  return guarded(async () => {
    const root = await realpath(folder);
    const info = await lstat(root, { bigint: true });
    const [dev, ino] = [String(info.dev), String(info.ino)];
    const apart = await privateStorage(root, storage);
    const found = await reading(root, () =>
      survey({ project, tree, root, storage: apart, dev, ino, grants: new Set(), policy: 0 }));
    return { dev, ino, birth: String(info.birthtimeNs), files: listing(found), omitted: found.omitted };
  });
}
