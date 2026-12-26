/**
 * Worktrees of a shared project. Making one is the host's own job: from the
 * committed state of a tree the actor may read, with no command of anyone's and
 * with no file that the tree it came from keeps back. Committing, pushing and
 * removing folders stay with the owner, in the app, and no team request does
 * any of them.
 */
import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { TeamRequestSchema, type Actor, type TeamRequest, type WorkspaceRecord } from "@gomsoon/protocol";
import { createWorktree, discardWorktree, type CreatedWorktree } from "../worktrees/create.js";
import { BranchExistsError } from "../worktrees/errors.js";
import { copyIncluded } from "../worktrees/include.js";
import { randomBranchName } from "../worktrees/names.js";
import { isWithin } from "../worktrees/removing.js";
import { mustGit } from "../worktrees/repository.js";
import type { SharedTrees } from "../worktrees/service.js";
import { heldRuns, publicationQueue } from "./conflicts.js";
import { guarded, reading, stillCurrent, treeView, type TreeView } from "./files.js";
import { git, ruledOut, survey, surveyFolder, type Survey } from "./ignore.js";
import { answer, answered, committed, TeamError, transact, type TeamState } from "./journal.js";
import { actorFor, permits, track } from "./roster.js";

type Request = Extract<TeamRequest, { action: "createTree" }>;
type Adopted = Awaited<ReturnType<SharedTrees["adopt"]>>;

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
  trees: readonly { tree: string; folder: string }[];
}

export interface TreesHost {
  /** Where Gomsoon makes worktrees. */
  root: string;
  /** Every share the host has had, ended ones too. */
  scopes(): readonly TreeScope[];
  /** Whether any workspace already stands for this folder. */
  knows(folder: string): boolean;
  add(input: Pick<WorkspaceRecord, "id" | "name" | "cwd" | "worktree">): Promise<unknown>;
  /** Whether a folder is being removed. */
  removing(folder: string): boolean;
  /** Saves that a share covers this folder, before its workspace is listed. */
  register(share: string, tree: string, folder: string): Promise<void>;
  /** Tells a share's history of what it has not heard yet. */
  announce(share: string): Promise<unknown>;
}

const permitted = (state: Readonly<TeamState>, actor: Actor) => {
  if (!permits(state, actor)) throw new TeamError("not_allowed");
};

/** Whether anything of a team's is going on in one of these trees or waits for a decision there. */
function working(state: Readonly<TeamState>, trees: ReadonlySet<string>): boolean {
  const runs = new Map(state.runs?.map((run) => [run.id, run]));
  // After a share has ended nobody can decide about its results, which are kept apart from the tree.
  const waiting = state.ended ? [] : [...publicationQueue(state), ...heldRuns(state)];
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

/** The same for the owner's own new worktree, against the folder that was shared. */
async function requireWithinProject(scope: TreeScope, tree: string, folder: string) {
  const owner = await actorFor(scope.share, "host");
  if (!owner) throw new TeamError("not_found");
  // Also refused when the repository is not the one that was approved.
  const view = await treeView(owner, scope.project);
  const shown = await reading(view.root, () => survey(view));
  await requireNoWider(view, shown, tree, folder);
}

export function createTrees(host: TreesHost) {
  /** Trees that a new one is being made from. */
  const making = new Set<{ tree: string }>();
  /** Requests under way, so that a repeat waits for the first. */
  const asked = new Map<string, Promise<unknown>>();

  async function branchFrom(checkout: string, commit: string, id: string): Promise<CreatedWorktree> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await createWorktree({
          cwd: checkout, root: host.root, ownerId: id, isolated: true,
          branch: { kind: "new", name: randomBranchName(), base: commit },
          isTaken: (path) => host.knows(path),
        });
      } catch (error) {
        if (!(error instanceof BranchExistsError) || attempt === 20) throw error;
      }
    }
  }

  async function build(actor: Actor, parent: string, request?: Request): Promise<string> {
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

    const id = `ws-${randomUUID()}`;
    const made = await branchFrom(top, commit, id);
    try {
      const folder = await placed(made.path, scope.rel);
      if (!folder) throw new TeamError("unsupported");
      await requireNoWider(view, shown, id, folder);
      // Only files that the team already reads in the tree this one came from.
      const readable = new Set(shown.entries.flatMap((entry) =>
        entry.type === "file" ? [posix.join(scope.rel, entry.path)] : []));
      await reading(view.root, () => copyIncluded(top, made.path, (path) => readable.has(path)));
      stillCurrent(actor, view);
      await host.register(actor.share, id, folder);
      // The decision, saved in the same order as removals: what is taken away before it wins.
      await transact(actor.share, (state) => {
        permitted(state, actor);
        if (request) answer(state, actor, request, id);
      });
      try {
        await host.add({
          id, name: request?.body.name ?? made.branch, cwd: made.path,
          worktree: { commonDir: made.commonDir, base: branch || null, baseCommit: commit },
        });
      } catch (error) {
        await transact(actor.share, (state) => {
          state.requests = state.requests.filter((r) => r.member !== actor.member || r.request !== request?.request);
        }).catch((left: unknown) => console.error("A tree that was not made is still recorded:", left));
        throw error;
      }
    } catch (error) {
      await discardWorktree(top, made).catch((left: unknown) => {
        console.error("A worktree that was not handed out could not be removed:", left);
      });
      throw error;
    }
    await host.announce(actor.share).catch((error: unknown) => {
      // The next read of the history tells it.
      console.error("A new shared tree could not be told yet:", error);
    });
    return id;
  }

  async function make(actor: Actor, parent: string, request?: Request): Promise<string> {
    const prior = await transact(actor.share, (state) => {
      permitted(state, actor);
      return request && answered(state, actor, request);
    });
    if (prior) return prior;
    if (!mayManage(actor.role, "create")) throw new TeamError("not_allowed");
    let over = () => {};
    const done = new Promise<void>((resolve) => { over = resolve; });
    // Losing access is answered only once nothing is being made any more.
    const forget = track(actor, () => done);
    try {
      return await build(actor, parent, request);
    } finally {
      over();
      forget();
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

    /** For a worktree the owner makes in the app. */
    async adopt(tree: string, path: string, repository: string): Promise<Adopted> {
      const own = await realpath(repository);
      const joined: string[] = [];
      const warnings: string[] = [];
      for (const scope of host.scopes()) {
        if (scope.repository !== own || committed(scope.share)?.ended) continue;
        const folder = await placed(path, scope.rel);
        if (!folder) continue;
        try {
          await guarded(() => requireWithinProject(scope, tree, folder));
        } catch (error) {
          // The owner keeps the worktree; the team is not given it.
          const why = (error as TeamError).code === "not_allowed"
            ? "it has files that the shared project keeps back"
            : "it could not be checked against the shared project";
          warnings.push(`The team was not given this worktree: ${why}`);
          continue;
        }
        await host.register(scope.share, tree, folder);
        joined.push(scope.share);
      }
      return {
        warnings,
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
      for (const scope of host.scopes()) {
        for (const tree of scope.trees) if (folder && isWithin(tree.folder, folder)) trees.add(tree.tree);
      }
      if ([...making].some((use) => trees.has(use.tree))) return true;
      for (const scope of host.scopes()) {
        if (await transact(scope.share, (state) => working(state, trees))) return true;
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
