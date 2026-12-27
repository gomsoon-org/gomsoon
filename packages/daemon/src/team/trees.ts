/**
 * Worktrees of a shared project. Making one is the host's own job: from the
 * committed state of a tree the actor may read, with no command of anyone's and
 * with no file that the tree it came from keeps back. One made or opened in the
 * app is the team's only once it has passed the same check. Committing, pushing
 * and removing folders stay with the owner, in the app, and no team request does
 * any of them.
 */
import { randomUUID } from "node:crypto";
import { lstat, realpath, rm } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { TeamRequestSchema, type Actor, type TeamRequest, type WorkspaceRecord } from "@gomsoon/protocol";
import { createWorktree, discardWorktree, ownerNote, type CreatedWorktree } from "../worktrees/create.js";
import { BranchExistsError } from "../worktrees/errors.js";
import { copyIncluded } from "../worktrees/include.js";
import { randomBranchName } from "../worktrees/names.js";
import { isWithin } from "../worktrees/removing.js";
import { listWorktrees, mustGit, refExists } from "../worktrees/repository.js";
import type { SharedTrees } from "../worktrees/service.js";
import { heldRuns, publicationQueue } from "./conflicts.js";
import { guarded, reading, sameStamp, stillCurrent, treeView, type Stamp, type TreeView } from "./files.js";
import { git, ruledOut, survey, surveyFolder, type SharedEntry, type Survey } from "./ignore.js";
import { answer, answered, committed, TeamError, transact, type TeamState } from "./journal.js";
import { actorFor, permits, track } from "./roster.js";
import { copySeen } from "./snapshot.js";

/** The shared folder in a checkout that a new worktree came from, and which folder that was. */
export interface Origin {
  folder: string;
  id: string;
}

type Request = Extract<TeamRequest, { action: "createTree" }>;
type Adopted = Awaited<ReturnType<SharedTrees["adopt"]>>;

/** Saved before a requested tree is made, so that a repeat can tell what is left of it. */
interface Begun {
  tree: string;
  commit: string;
  branch: string;
}

/** Making a tree is anyone's in the share; the host's repository is the owner's alone. */
export function mayManage(role: Actor["role"], op: "create" | "commit" | "push" | "remove"): boolean {
  return op === "create" || role === "owner";
}

/** One shared project, as far as its worktrees go. */
export interface TreeScope {
  share: string;
  /** The workspace that was shared. */
  project: string;
  /** git's shared folder, and where the project is inside each checkout of it. */
  repository: string | null;
  rel: string;
  trees: readonly { tree: string; folder: string; id?: string }[];
  /** Folders it was not given, each with the folders whose rules it has to pass as well. */
  withheld?: readonly { folder: string; origins: readonly Origin[] }[];
}

export interface TreesHost {
  /** Where Gomsoon makes worktrees. */
  root: string;
  /** Every share the host has had, ended ones too. */
  scopes(): readonly TreeScope[];
  /** Whether any workspace already stands for this folder. */
  knows(folder: string): boolean;
  /** Whether a workspace of this ID was ever saved. */
  listed(tree: string): boolean;
  /** Whether any workspace or chat of the host's is in this folder or below it. */
  used(folder: string): boolean;
  add(input: Pick<WorkspaceRecord, "id" | "name" | "cwd" | "worktree">): Promise<unknown>;
  /** Whether a folder is being removed. */
  removing(folder: string): boolean;
  /** Saves that a share covers this folder, before its workspace is listed. */
  register(share: string, tree: string, folder: string): Promise<void>;
  /** Saves what a folder that was not given to a share came from. */
  withhold(share: string, folder: string, origins: Origin[]): Promise<void>;
  /** Tells a share's history of what it has not heard yet. */
  announce(share: string): Promise<unknown>;
}

const permitted = (state: Readonly<TeamState>, actor: Actor) => {
  if (!permits(state, actor)) throw new TeamError("not_allowed");
};

/** Whether a share has anything to do with removing these workspaces, and `folder` when it goes. */
export function covers(scope: TreeScope, workspaces: ReadonlySet<string>, folder?: string): boolean {
  return scope.trees.some((tree) => workspaces.has(tree.tree) || (!!folder && isWithin(tree.folder, folder)));
}

/** Whether anything of a team's is going on in one of these trees or waits for a decision there. */
function working(state: Readonly<TeamState>, trees: ReadonlySet<string>): boolean {
  const runs = new Map(state.runs?.map((run) => [run.id, run]));
  // Also after a share has ended: what it left undecided is still the owner's to resolve.
  const waiting = [...publicationQueue(state), ...heldRuns(state)];
  return (
    (state.runs ?? []).some((run) => trees.has(run.tree) && ["queued", "running", "limited"].includes(run.state)) ||
    waiting.some((id) => trees.has(runs.get(id)!.tree)) ||
    (state.applications ?? []).some((application) => trees.has(application.tree))
  );
}

/** The folder of a checkout that the project is, when it is really there and no link leads to it. */
async function placed(checkout: string, rel: string): Promise<string | undefined> {
  const folder = join(checkout, rel);
  const real = await realpath(folder).catch(() => undefined);
  return real === folder && (await lstat(folder)).isDirectory() ? folder : undefined;
}

/** Which folder a path is now, when it is a real one that no link leads to. */
async function identityOf(folder: string): Promise<string | undefined> {
  if ((await realpath(folder).catch(() => undefined)) !== folder) return undefined;
  const info = await lstat(folder, { bigint: true });
  return info.isDirectory() ? `${info.dev}:${info.ino}` : undefined;
}

/** A path and the folders above it, as the rules are asked about them. */
const lineage = (path: string) =>
  path.split("/").map((_, at, parts) => ({ path: parts.slice(0, at + 1).join("/"), folder: at + 1 < parts.length }));

/**
 * Refuses a new tree that would show what the one it came from keeps back:
 * the committed files can differ from what is in that tree now.
 */
async function requireNoWider(view: TreeView, shown: Survey, tree: string, folder: string): Promise<void> {
  const { files } = await surveyFolder(view.project, tree, folder, view.storage);
  const paths = files.filter((file) => file.excluded === null).map((file) => file.path);
  const asked = new Map(paths.flatMap(lineage).map((entry) => [entry.path + (entry.folder ? posix.sep : ""), entry]));
  const ruled = await ruledOut(view.storage, shown.rules, [...asked.values()]);
  if (ruled.size || paths.some((path) => lineage(path).some((entry) => shown.excluded.has(entry.path)))) {
    throw new TeamError("not_allowed");
  }
}

/** A tree of a share as its own files are surveyed. */
interface Target {
  project: string;
  tree: string;
  folder: string;
  storage: string;
}

/**
 * The same for the owner's own new worktree, against the folder that was shared
 * and against those it came from.
 */
async function requireWithinProject(
  scope: TreeScope, tree: string, folder: string, origins: readonly Origin[],
): Promise<Target> {
  const owner = await actorFor(scope.share, "host");
  if (!owner) throw new TeamError("not_found");
  // Also refused when the repository is not the one that was approved.
  const view = await treeView(owner, scope.project);
  // A folder that is not the one that was found can no longer say what was kept back there.
  const unchanged = async () => {
    for (const origin of origins) {
      if ((await identityOf(origin.folder)) !== origin.id) throw new TeamError("failed");
    }
  };
  await unchanged();
  const roots = new Set([view.root, ...origins.map((origin) => origin.folder)]);
  // Twice, so that a rule added while the new tree was looked through is seen.
  for (const root of [...roots, ...roots]) {
    const from = root === view.root ? view : { ...view, root, grants: new Set<string>() };
    const shown = await reading(root, () => survey(from));
    await requireNoWider(view, shown, tree, folder);
  }
  await unchanged();
  return { project: view.project, tree, folder, storage: view.storage };
}

/**
 * The files listed for a new worktree that the team reads where they come from,
 * each copied as the very file that was surveyed, following no link. `targets`
 * are the trees of shares that the copies go into.
 */
function included(sources: { actor: Actor; view: TreeView; shown: Survey; rel: string }[], targets: Target[]) {
  type File = Extract<SharedEntry, { type: "file" }>;
  const files = new Map(sources.flatMap(({ view, shown, rel }) => shown.entries.flatMap((entry) =>
    entry.type === "file" ? [[posix.join(rel, entry.path), { view, entry }] as const] : [])));
  /** Each copy as it was left, so that only that very file is ever removed again. */
  const written = new Map<string, { view: TreeView; entry: File; path: string; left: Stamp }>();
  const takeBack = async (destinations: string[]) => {
    for (const destination of destinations) {
      const { left } = written.get(destination)!;
      const now = await lstat(destination, { bigint: true }).catch(() => undefined);
      // What someone else has changed or put there since is theirs.
      if (now && sameStamp(left, now)) await rm(destination);
      written.delete(destination);
    }
  };
  return {
    has: (path: string) => files.has(path),
    async copy(path: string, destination: string): Promise<boolean> {
      // What is there already is the worktree's own, and stays.
      if (await lstat(destination).catch(() => null)) return false;
      const from = files.get(path)!;
      try {
        await reading(from.view.root, () => copySeen(from.view, from.entry, [destination], async (file) => {
          await file.chmod(Number(from.entry.stamp.mode) & 0o777);
          written.set(destination, { ...from, path, left: await file.stat({ bigint: true }) });
        }));
      } catch (error) {
        if (written.has(destination)) await takeBack([destination]);
        throw error;
      }
      return true;
    },
    discard: () => takeBack([...written.keys()]),
    /**
     * Looks again, rules and all, and takes back what a source no longer hands
     * out as it was copied, or a target would not keep ignored as its source
     * does: there, withdrawing the approval would not take it from the team.
     * Returns a warning for each, and the later surveys of the sources.
     */
    async confirm(into: Target[] = targets): Promise<{ warnings: string[]; surveys: Survey[] }> {
      try {
        const surveys: Survey[] = [];
        const warnings: string[] = [];
        const omit = async (destinations: string[], why: string) => {
          warnings.push(...destinations.map((destination) => `${written.get(destination)!.path} was not copied: ${why}`));
          await takeBack(destinations);
        };
        for (const { actor, view } of sources) {
          // The same folder still. Not asked of the host's records, which close a
          // folder while its removal is tried, and the removal asks about this use.
          const now = await lstat(view.root, { bigint: true });
          if (!now.isDirectory() || String(now.dev) !== view.dev || String(now.ino) !== view.ino) {
            throw new TeamError("stale");
          }
          const later = await reading(view.root, () => survey(view));
          stillCurrent(actor, view);
          const kept = new Map(later.entries.map((entry) => [entry.path, entry]));
          await omit([...written].flatMap(([destination, from]) => {
            const found = kept.get(from.entry.path);
            const same = found?.type === "file" && sameStamp(from.entry.stamp, found.stamp);
            return from.view === view && !same ? [destination] : [];
          }), "it is no longer shared as it was copied");
          surveys.push(later);
        }
        for (const { project, tree, folder, storage } of written.size ? into : []) {
          const { files } = await surveyFolder(project, tree, folder, storage);
          const visible = new Set(files.filter((file) => file.excluded === null)
            .map((file) => join(folder, file.path).normalize("NFC")));
          await omit([...written.keys()].filter((destination) => visible.has(destination.normalize("NFC"))),
            "the new worktree would not keep it ignored");
        }
        return { warnings, surveys };
      } catch (error) {
        await takeBack([...written.keys()]);
        throw error;
      }
    },
  };
}

export function createTrees(host: TreesHost) {
  /** Trees that a new one is being made from. */
  const making = new Set<{ tree: string }>();
  /** Requests under way, so that a repeat waits for the first. */
  const asked = new Map<string, Promise<unknown>>();

  async function branchFrom(
    checkout: string, commit: string, id: string, chosen: (branch: string) => Promise<void>,
  ): Promise<CreatedWorktree> {
    for (let attempt = 1; ; attempt++) {
      const name = randomBranchName();
      await chosen(name);
      try {
        return await createWorktree({
          cwd: checkout, root: host.root, ownerId: id, isolated: true,
          branch: { kind: "new", name, base: commit },
          isTaken: (path) => host.knows(path),
        });
      } catch (error) {
        if (!(error instanceof BranchExistsError) || attempt === 20) throw error;
      }
    }
  }

  /**
   * Takes back the worktrees that carry the ownership note of a tree that was
   * never listed. Refused while anything else of the attempt is left: what cannot
   * be told to be its own is not removed, and no second one is made beside it.
   */
  async function clear(checkout: string, { tree, commit, branch }: Begun): Promise<void> {
    const root = await realpath(host.root).catch(() => host.root);
    for (const found of await listWorktrees(checkout)) {
      if (found.missing || !isWithin(found.path, root)) continue;
      const note = await ownerNote(found.path);
      if (note?.id !== tree || note.path !== found.path) continue;
      if (host.used(found.path)) {
        throw new TeamError("failed", { cause: new Error(`${found.path} is in use and is left as it is`) });
      }
      // Refused unless it is still on its branch, at its commit, with nothing done there.
      await discardWorktree(checkout, { path: found.path, branch, madeBranchAt: commit, isolated: true });
    }
    // The branch, or a folder named for it, shows a stop before the note was written.
    const named = new RegExp(`^${branch}(-\\d+)?$`);
    const left = (await listWorktrees(checkout)).some((found) =>
      found.branch === branch || (isWithin(found.path, root) && named.test(basename(found.path))));
    if (left || (await refExists(checkout, `refs/heads/${branch}`))) {
      throw new TeamError("failed", { cause: new Error(`An earlier attempt left the branch or folder ${branch}`) });
    }
  }

  const forget = (state: TeamState, actor: Actor, request: Request) => {
    state.requests = state.requests.filter((r) => r.member !== actor.member || r.request !== request.request);
  };

  async function build(actor: Actor, parent: string, request?: Request, begun?: Begun): Promise<string> {
    const scope = host.scopes().find((found) => found.share === actor.share);
    if (!scope?.repository) throw new TeamError("unsupported");
    const view = await treeView(actor, parent);
    const shown = await reading(view.root, () => survey(view));
    stillCurrent(actor, view);
    const top = (await mustGit(view.root, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
    const head = await git(view.root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    if (head.exitCode !== 0) throw new TeamError("unsupported");
    const commit = head.stdout.trim();
    const branch = (await git(view.root, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim();

    const id = begun?.tree ?? `ws-${randomUUID()}`;
    // What an attempt that was cut short left behind goes first, or nothing new is made.
    if (begun) await clear(top, begun);
    let trying: Begun = begun ?? { tree: id, commit, branch: "" };
    const files = included([{ actor, view, shown, rel: scope.rel }], []);
    try {
      const made = await branchFrom(top, commit, id, async (name) => {
        trying = { tree: id, commit, branch: name };
        if (!request) return;
        await transact(actor.share, (state) => {
          permitted(state, actor);
          forget(state, actor, request);
          answer(state, actor, request, trying);
        });
      });
      const folder = await placed(made.path, scope.rel);
      if (!folder) throw new TeamError("unsupported");
      // Only files that the team already reads in the tree this one came from.
      await copyIncluded(top, made.path, files);
      const { warnings, surveys } = await files.confirm(
        [{ project: view.project, tree: id, folder, storage: view.storage }]);
      for (const warning of warnings) console.warn(warning);
      await requireNoWider(view, surveys[0]!, id, folder);
      stillCurrent(actor, view);
      await host.register(actor.share, id, folder);
      // The decision, saved in the same order as removals: what is taken away before it wins.
      await transact(actor.share, (state) => permitted(state, actor));
      await host.add({
        id, name: request?.body.name ?? made.branch, cwd: made.path,
        worktree: { commonDir: made.commonDir, base: branch || null, baseCommit: commit },
      });
    } catch (error) {
      if (!host.listed(id)) {
        // The record of the request stays while anything is left, so that no second one is made.
        await files.discard()
          .then(() => clear(top, trying))
          .then(() => request && transact(actor.share, (state) => forget(state, actor, request)))
          .catch((left: unknown) => console.error("A worktree that was not handed out is left:", left));
      }
      throw error;
    }
    await host.announce(actor.share).catch((error: unknown) => {
      // The next read of the history tells it.
      console.error("A new shared tree could not be told yet:", error);
    });
    return id;
  }

  async function make(actor: Actor, parent: string, request?: Request): Promise<string> {
    const begun = await transact(actor.share, (state) => {
      permitted(state, actor);
      return request && answered<Begun>(state, actor, request);
    });
    if (begun && host.listed(begun.tree)) return begun.tree;
    if (!mayManage(actor.role, "create")) throw new TeamError("not_allowed");
    let over = () => {};
    const done = new Promise<void>((resolve) => { over = resolve; });
    // Losing access is answered only once nothing is being made any more.
    const untrack = track(actor, () => done);
    try {
      return await build(actor, parent, request, begun);
    } finally {
      over();
      untrack();
    }
  }

  /** The tree of a share that a folder of the owner's is, as its team reads it now. */
  async function sourceOf(scope: TreeScope, checkout: string) {
    try {
      const folder = await placed(checkout, scope.rel);
      const found = scope.trees.find((tree) => tree.folder === folder);
      const actor = found && (await actorFor(scope.share, "host"));
      if (!actor) return undefined;
      const view = await treeView(actor, found.tree);
      const shown = await reading(view.root, () => survey(view));
      return { actor, view, shown, rel: scope.rel };
    } catch (error) {
      console.error("Could not tell which listed files a shared project lets through:", error);
      return undefined;
    }
  }

  return {
    /** A new worktree from the committed state of the tree `parent`. Returns its ID. */
    create(actor: Actor, parent: string, request?: Request): Promise<string> {
      if (request) {
        const parsed = TeamRequestSchema.safeParse(request);
        if (!parsed.success || parsed.data.action !== "createTree" || parsed.data.body.from !== parent) {
          return Promise.reject(new TeamError("invalid"));
        }
        if (request.share !== actor.share) return Promise.reject(new TeamError("not_allowed"));
      }
      // Counted before anything yields, so that a removal of the parent sees it.
      const use = { tree: parent };
      making.add(use);
      const key = JSON.stringify([actor.share, actor.member, request?.request ?? randomUUID()]);
      const result = (asked.get(key) ?? Promise.resolve())
        .then(() => guarded(() => make(actor, parent, request)));
      const over = result.catch(() => {}).then(() => {
        making.delete(use);
        if (asked.get(key) === over) asked.delete(key);
      });
      asked.set(key, over);
      return result;
    },

    /**
     * For a worktree of the owner's: one just made in the app, with `source` the
     * checkout it was made from and `base` the branch it starts at, or one
     * `opened` there as that folder.
     */
    async adopt(
      tree: string, path: string, repository: string,
      { source, base, opened }: { source?: string; base?: string | null; opened?: string } = {},
    ): Promise<Adopted> {
      const own = await realpath(repository);
      const joined: string[] = [];
      const warnings: string[] = [];
      const sources: Parameters<typeof included>[0] = [];
      const targets: Target[] = [];
      const holders = base
        ? (await listWorktrees(path)).filter((found) => found.branch === base && !found.missing)
        : [];
      for (const scope of host.scopes()) {
        if (scope.repository !== own || committed(scope.share)?.ended) continue;
        const folder = await placed(path, scope.rel).catch(() => undefined);
        if (!folder || (opened && opened !== path && opened !== folder)) continue;
        // A tree that is closed stays closed, and one folder is one tree.
        if (scope.trees.some((found) => found.tree === tree || (found.folder === folder && host.listed(found.tree)))) {
          continue;
        }
        // What was saved stays as it was found, also when another folder is there now.
        const origins: Origin[] = [...(scope.withheld?.find((found) => found.folder === folder)?.origins ?? [])];
        for (const checkout of new Set([...(source === undefined ? [] : [source]), ...holders.map((h) => h.path)])) {
          if (checkout === path) continue;
          const at = join(checkout, scope.rel);
          const root = await placed(checkout, scope.rel);
          const now = root && (await identityOf(root));
          // Where the team has a tree, only the folder that was approved for it can speak for it.
          const approved = scope.trees.filter((found) => found.folder === at && host.listed(found.tree));
          const id = approved.length && !(now && approved.some((found) => found.id === now))
            ? approved.at(-1)!.id ?? "" : now;
          if (id !== undefined && !origins.some((found) => found.folder === at && found.id === id)) {
            origins.push({ folder: at, id });
          }
        }
        let target: Target;
        try {
          target = await guarded(() => requireWithinProject(scope, tree, folder, origins));
        } catch (error) {
          // The owner keeps the worktree; the team is not given it.
          const why = (error as TeamError).code === "not_allowed"
            ? "it has files that the shared project keeps back"
            : "it could not be checked against the shared project";
          warnings.push(`The team was not given this worktree: ${why}`);
          if (origins.length) await host.withhold(scope.share, folder, origins);
          continue;
        }
        await host.register(scope.share, tree, folder);
        joined.push(scope.share);
        targets.push(target);
        const from = source === undefined ? undefined : await sourceOf(scope, source);
        if (from) sources.push(from);
      }
      return {
        warnings,
        files: source === undefined ? undefined : included(sources, targets),
        announce: async () => {
          for (const share of joined) {
            await host.announce(share).catch((error: unknown) => {
              console.error("A new shared tree could not be told yet:", error);
            });
          }
        },
      };
    },

    async held(workspaces: string[], folder?: string): Promise<boolean> {
      const trees = new Set(workspaces);
      const touching = host.scopes().filter((scope) => covers(scope, trees, folder));
      for (const scope of touching) {
        for (const tree of scope.trees) if (folder && isWithin(tree.folder, folder)) trees.add(tree.tree);
      }
      if ([...making].some((use) => trees.has(use.tree))) return true;
      for (const scope of touching) {
        // A record that cannot be read may hold anything.
        if (await transact(scope.share, (state) => working(state, trees)).catch(() => true)) return true;
      }
      return false;
    },
  };
}

export type Trees = ReturnType<typeof createTrees>;

let installed: Trees | undefined;

/** Installed by the daemon that holds the team folder. */
export function configureTeamTrees(trees: Trees | undefined): void {
  installed = trees;
}

export const createTree = (actor: Actor, parent: string, request?: Request): Promise<string> =>
  installed ? installed.create(actor, parent, request) : Promise.reject(new TeamError("unavailable"));
