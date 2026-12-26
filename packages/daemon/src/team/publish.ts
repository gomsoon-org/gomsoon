/**
 * Putting completed runs' changes into the project: for each tree, one run at a
 * time in the order they finished; trees do not wait for each other.
 *
 * What is owed is read from the record, never from who called: a call is only a
 * wakeup, so one that is lost or made twice changes nothing. Removing a member
 * and deciding to write are saved in the same order, and the first one counts.
 */
import type { Actor } from "@gomsoon/protocol";
import { holdUnwritable, preparePublication, publicationQueue, type PreparedPlan } from "./conflicts.js";
import { partial, treeView, writing } from "./files.js";
import { TeamError, transact, type TeamState } from "./journal.js";
import type { ChangeSet } from "./merge.js";
import { advance, prepareApplication } from "./recovery.js";
import { lapsed, permits } from "./roster.js";

export interface PublisherHost {
  /** Tells the history what saved decisions still owe it. Never fails. */
  told(share: string): Promise<void>;
}

/** One pass over one tree that is going on. */
interface Lane {
  /** Woken again while it was going, so it looks once more. */
  again: boolean;
  done: Promise<void>;
}

/** How often one run is taken up, or compared again, before that is given up. */
const tries = 3;

const applicationIn = (state: Readonly<TeamState>, tree: string) =>
  state.applications?.find((found) => found.tree === tree);

export function createPublisher(host: PublisherHost) {
  const lanes = new Map<string, Lane>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const delays = new Map<string, number>();
  let closed = false;

  /** Compares the run afresh and writes it, with nobody else in the tree. */
  async function apply(share: string, run: string): Promise<void> {
    const seen = await transact(share, (state) => {
      const owner = state.members.find((member) => member.role === "owner")!;
      return {
        tree: state.runs!.find((found) => found.id === run)!.tree,
        copies: structuredClone(state.runs!.find((found) => found.id === run)!.snapshot!),
        owner: { share, member: owner.id, role: owner.role, epoch: owner.epoch } satisfies Actor,
      };
    });
    const view = await treeView(seen.owner, seen.tree).catch((error: unknown) => {
      if (error instanceof TeamError && error.code === "not_found") return undefined;
      throw error;
    });
    // A tree that is not there holds the run, which comparing it records.
    if (!view) return void (await preparePublication(share, run));

    await writing(view.root, async () => {
      // Nothing is written in, inside or around a tree that holds part of a change.
      if (partial(view.root)) throw new TeamError("unavailable");
      let plan: PreparedPlan;
      for (let attempt = 1; ; attempt++) {
        const compared = await preparePublication(share, run, true);
        if (!compared) return;
        plan = compared;
        const ready = await prepareApplication(plan, seen.copies, view.root);
        if (ready === "ready") break;
        // `changed`: the tree did not hold what was just compared. A failure to look throws instead.
        if (ready === "unsupported" || attempt === tries) return holdUnwritable(share, run, plan.authority);
      }
      const revision = await transact(share, (state) => {
        const folder = `${plan.dev}:${plan.ino}`;
        (state.applications ??= []).push({ run, tree: seen.tree, root: view.root, folder, phase: "prepared" });
        return state.publications.find((entry) => entry.run === run)?.revision;
      });
      // The point of decision. What was taken away before it is not written.
      await transact(share, (state) => {
        const application = state.applications?.find((found) => found.run === run);
        if (application && publicationQueue(state).includes(run) && !lapsed(state, plan.authority) &&
            (state.fileGrants?.policy ?? 0) === plan.policy &&
            state.publications.find((entry) => entry.run === run)?.revision === revision) {
          application.phase = "writing";
        }
      });
      // One that was not decided is dropped here.
      await advance(share, run);
    });
  }

  async function drain(share: string, tree: string): Promise<void> {
    let last: string | undefined;
    let taken = 0;
    while (!closed) {
      const next = await transact(share, (state) => {
        const application = applicationIn(state, tree);
        if (application) return { application: structuredClone(application) };
        // Nothing is published once sharing has ended.
        if (state.ended) return undefined;
        const head = publicationQueue(state)
          .map((id) => state.runs!.find((run) => run.id === id)!)
          .find((run) => run.tree === tree);
        // Its end is told first. Whoever tells it calls again.
        return head?.reported ? { head: head.id } : undefined;
      });
      if (!next) return;
      if (next.application) {
        const { root, run } = next.application;
        const rest = await writing(root, () => advance(share, run));
        await host.told(share);
        if (rest === "blocked") throw new TeamError("unavailable");
        continue;
      }
      taken = next.head === last ? taken + 1 : 1;
      if (taken > tries) throw new TeamError("stale");
      last = next.head;
      try {
        await apply(share, next.head!);
      } finally {
        await host.told(share);
      }
    }
  }

  function later(share: string, tree: string, key: string) {
    if (closed || timers.has(key)) return;
    const delay = delays.get(key) ?? 1_000;
    delays.set(key, Math.min(delay * 2, 60_000));
    const timer = setTimeout(() => {
      timers.delete(key);
      void pass(share, tree);
    }, delay);
    timer.unref();
    timers.set(key, timer);
  }

  /** Never rejects: what could not be done is in the record and is tried again. */
  function pass(share: string, tree: string): Promise<void> {
    const key = share + " " + tree;
    const going = lanes.get(key);
    if (going) {
      going.again = true;
      return going.done;
    }
    if (closed) return Promise.resolve();
    const lane: Lane = { again: false, done: Promise.resolve() };
    lanes.set(key, lane);
    lane.done = (async () => {
      try {
        do {
          lane.again = false;
          await drain(share, tree);
        } while (lane.again && !closed);
        delays.delete(key);
      } catch (error) {
        console.error("A shared result could not be applied yet:", error);
        later(share, tree, key);
      } finally {
        lanes.delete(key);
      }
    })();
    return lane.done;
  }

  const publisher = {
    /** Looks at every tree of a share that is owed something. */
    async wake(share: string): Promise<void> {
      const trees = await transact(share, (state) => [...new Set([
        ...(state.applications ?? []).map((application) => application.tree),
        ...publicationQueue(state).map((id) => state.runs!.find((run) => run.id === id)!.tree),
      ])]);
      await Promise.all(trees.map((tree) => pass(share, tree)));
    },

    /**
     * For a daemon that has just started, before anything reads: finishes or
     * takes back what the last one was writing.
     */
    async recover(share: string): Promise<void> {
      const left = await transact(share, (state) => structuredClone(state.applications ?? []));
      for (const { root, run } of left) {
        await writing(root, () => advance(share, run)).catch((error: unknown) => {
          // The tree stays closed to readers and is taken up again.
          console.error("A shared project's files could not be brought to rest:", error);
        });
      }
    },

    pass,

    /** Starts nothing more, and answers once what was being written is at rest. */
    async close(): Promise<void> {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      await Promise.all([...lanes.values()].map((lane) => lane.done));
    },
  };
  installed = publisher;
  return publisher;
}

export type Publisher = ReturnType<typeof createPublisher>;

let installed: Publisher | undefined;

/**
 * Applies the run that `batch` names, after those of its tree that finished
 * before it. For the run's requester or the owner. What the batch says of the
 * changes is not relied on: they are compared again right before writing.
 * `held`: they are not in the project.
 */
export async function publish(actor: Actor, batch: ChangeSet): Promise<"applied" | "held"> {
  await transact(actor.share, (state) => {
    if (!permits(state, actor)) throw new TeamError("not_allowed");
    const run = state.runs?.find((found) => found.id === batch.runId);
    if (!run || run.tree !== batch.tree) throw new TeamError("not_found");
    if (actor.role !== "owner" && run.member !== actor.member) throw new TeamError("not_allowed");
  });
  if (!installed) throw new TeamError("unavailable");
  await installed.pass(actor.share, batch.tree);
  return transact(actor.share, (state) =>
    state.publications.some((entry) => entry.run === batch.runId && entry.state === "applied") ? "applied" : "held");
}
