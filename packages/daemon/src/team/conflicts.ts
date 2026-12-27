/**
 * Held changes, and the queue of those that may go on. A run's requester or the
 * owner may ask for a held result again, which compares it afresh, or throw it
 * away. Once the requester's access is gone, only the owner may.
 *
 * Every decision is saved with what the history is still to be told of it, and
 * names the version it was made about, so that of two made about one version
 * only the first counts. Nothing here writes to a project.
 */
import { dirname, join } from "node:path";
import { TeamPathSchema, type Actor, type TeamRequest, type TeamResponse } from "@gomsoon/protocol";
import {
  answer, answered, committed, owe, TeamError, transact, type HeldReason, type Publication, type TeamRun, type TeamState,
} from "./journal.js";
import { planPublication, resultLinks, type ReadyPlan } from "./merge.js";
import { authorized, lapsed, permits } from "./roster.js";
import { changedFiles, releaseSnapshot, reviewChanges, type FileChange, type Review, type Snapshot } from "./snapshot.js";

/** A held change with all of its files; a response carries them a page at a time. */
export type HeldChange = Omit<Extract<TeamResponse, { type: "held" }>["body"], "next">;

/**
 * A plan to write now. It depends on the access of `authority`, its requester or
 * whoever asked for it again, which whatever writes it checks once more, along
 * with the plan's `policy` and every expected state.
 */
export type PreparedPlan = ReadyPlan & { authority: { member: string; epoch: number } };

const published = (state: Readonly<TeamState>, run: string) => state.publications.find((entry) => entry.run === run);

/**
 * The runs whose changes wait to be applied, in the order to take them. It is
 * read from the record, so nothing is lost with a daemon or a missed call.
 */
export function publicationQueue(state: Readonly<TeamState>): string[] {
  const runs = new Map(state.runs?.map((run) => [run.id, run]));
  return state.completed.filter((id) => {
    const run = runs.get(id);
    // A plan changes nothing, whatever a record of it says.
    return run?.mode !== "plan" && run?.held === null && !!run.changed && published(state, id)?.state !== "applied";
  });
}

/**
 * For the host alone: the runs whose changes are held and were not thrown away.
 * With `publicationQueue` that is all a share has unresolved, also after it ends.
 */
export function heldRuns(state: Readonly<TeamState>): string[] {
  return (state.runs ?? [])
    .filter((run) => !!run.held && !!run.changed && published(state, run.id)?.state !== "discarded")
    .map((run) => run.id);
}

/** The run, for someone who may act on it. */
function reachable(state: Readonly<TeamState>, actor: Actor, id: string): TeamRun {
  if (!permits(state, actor)) throw new TeamError("not_allowed");
  const run = state.runs?.find((found) => found.id === id);
  if (!run) throw new TeamError("not_found");
  if (actor.role !== "owner" && (run.member !== actor.member || lapsed(state, run))) {
    throw new TeamError("not_allowed");
  }
  return run;
}

/** Its version, while it has changes that are held and were not thrown away. */
function held(state: Readonly<TeamState>, run: TeamRun): { revision: number; reason: HeldReason } {
  const entry = published(state, run.id);
  if (!run.reported || !run.changed || !run.held || entry?.state === "discarded") throw new TeamError("stale");
  return { revision: entry?.revision ?? 0, reason: run.held };
}

function shown(state: Readonly<TeamState>, run: TeamRun, revision: number): void {
  if (held(state, run).revision !== revision) throw new TeamError("stale");
}

/** Records a decision as the next version of the run's change. Returns that version. */
export function decide(state: TeamState, run: string, to: Publication["state"], by?: Actor): number {
  const revision = (published(state, run)?.revision ?? 0) + 1;
  state.publications = [
    ...state.publications.filter((entry) => entry.run !== run),
    { run, state: to, revision, ...(by ? { by: { member: by.member, epoch: by.epoch } } : {}) },
  ];
  return revision;
}

function hold(state: TeamState, run: TeamRun, reason: HeldReason, request?: string, conflicts?: string[]): void {
  run.held = reason;
  const revision = decide(state, run.id, "held");
  if (reason === "conflict" && conflicts) published(state, run.id)!.conflicts = conflicts;
  owe(state, request ?? `host-${run.id}-${revision}`, 0, [{
    type: "file",
    body: { of: "change", tree: run.tree, change: run.id, run: run.id, revision, state: "held", reason },
  }]);
}

export const resultOf = (taken: Snapshot): Snapshot => ({ ...taken, root: join(dirname(taken.root), "result") });

/**
 * Removes the copies of the results that were thrown away. A run that was not
 * collected may still have its guest, so its copies stay until a restart.
 */
export async function releaseDiscarded(share: string, restarted = false): Promise<void> {
  const left = await transact(share, (state) => (state.runs ?? []).flatMap((run) =>
    run.snapshot && (restarted || run.collected) && published(state, run.id)?.state === "discarded"
      ? [{ id: run.id, snapshot: run.snapshot }] : []));
  for (const { id, snapshot } of left) {
    try {
      await releaseSnapshot(snapshot);
      await transact(share, (state) => {
        const run = state.runs!.find((found) => found.id === id)!;
        delete run.snapshot;
        run.collected = false;
      });
    } catch (error) {
      // The decision stands; the next start tries again.
      console.error("The copies of a discarded result could not be removed:", error);
    }
  }
}

/**
 * For the run's requester or the owner: compares a held result afresh, or throws
 * it away. `seen` is the request and the version of the change that was shown;
 * the same request again changes nothing. A result that is clear is queued for
 * publication, never called applied.
 */
export async function resolveHeld(
  actor: Actor, runId: string, choice: "retry" | "discard", seen: { request: string; revision: number },
): Promise<void> {
  const asked = (run: TeamRun): TeamRequest => ({
    version: 1, share: actor.share, request: seen.request, action: "resolve",
    body: { tree: run.tree, change: runId, revision: seen.revision, resolution: choice },
  });
  const first = await transact(actor.share, (state) => {
    const run = reachable(state, actor, runId);
    const repeat = !!answered(state, actor, asked(run));
    if (!repeat) shown(state, run, seen.revision);
    return { repeat, run: structuredClone(run) };
  });

  if (!first.repeat && choice === "discard") {
    await transact(actor.share, (state) => {
      const run = reachable(state, actor, runId);
      if (answered(state, actor, asked(run))) return;
      shown(state, run, seen.revision);
      const revision = decide(state, runId, "discarded");
      answer(state, actor, asked(run), runId);
      owe(state, seen.request, 0, [{
        type: "file", body: { of: "change", tree: run.tree, change: runId, run: runId, revision, state: "discarded" },
      }]);
    });
  }
  if (choice === "discard") return releaseDiscarded(actor.share);
  if (first.repeat) return;

  const taken = first.run.snapshot;
  // Without all of the run's work there is nothing to compare.
  if (!first.run.collected || !taken) throw new TeamError("unsupported");
  const plan = await planPublication(runId, taken, resultOf(taken), actor);
  await transact(actor.share, (state) => {
    const run = reachable(state, actor, runId);
    if (answered(state, actor, asked(run))) return;
    // Decided meanwhile by someone else, about the same version.
    shown(state, run, seen.revision);
    if (plan.status === "apply") {
      run.held = null;
      decide(state, runId, "ready", actor);
      state.completed = [...state.completed.filter((id) => id !== runId), runId];
    } else hold(state, run, plan.reason, seen.request, plan.conflicts);
    answer(state, actor, asked(run), runId);
  });
}

/**
 * A held change as its requester or the owner may see it now: its version, its
 * copies and what comparing them against what is shared now says. `review` is
 * missing when not all of the work was collected, and also when the host cannot
 * compare (`unlisted`), in which case no name of it can be given.
 */
export async function reviewHeld(actor: Actor, runId: string) {
  const found = await transact(actor.share, (state) => {
    const run = reachable(state, actor, runId);
    const owner = state.members.find((member) => member.role === "owner")!;
    return {
      ...held(state, run), run: structuredClone(run),
      host: { share: state.share, member: owner.id, role: owner.role, epoch: owner.epoch } satisfies Actor,
    };
  });
  const { snapshot, collected, tree } = found.run;
  let review: Review | undefined;
  let unlisted = false;
  if (collected && snapshot) {
    review = await resultLinks(snapshot)
      .then((links) => reviewChanges(found.host, snapshot, resultOf(snapshot).root, links))
      .catch(() => { unlisted = true; return undefined; });
  }
  if (!authorized(actor)) throw new TeamError("not_allowed");
  return { tree, revision: found.revision, reason: found.reason, snapshot, review, unlisted };
}

/** Whether a file of the review may be named to members: shared now, and a name the protocol carries. */
export const nameable = (review: Review, path: string) =>
  !review.unnamed.has(path) && TeamPathSchema.safeParse(path).success;

/** Throws once the actor may no longer see this version of the held change. Nothing is awaited. */
export function stillHeld(actor: Actor, runId: string, revision: number): void {
  const state = committed(actor.share);
  if (!state) throw new TeamError("not_allowed");
  shown(state, reachable(state, actor, runId), revision);
}

/**
 * What a held change is, for its requester or the owner: why, and which files.
 * A file that is not shared now is left out by name.
 */
export async function heldChange(actor: Actor, runId: string): Promise<HeldChange> {
  const { tree, revision, reason, review, unlisted } = await reviewHeld(actor, runId);
  const files = review?.files.filter((file) => nameable(review, file.path)) ?? [];
  return { tree, change: runId, revision, reason, files, ...(unlisted ? { unlisted: true as const } : {}) };
}

/** Results that were neither applied nor thrown away when sharing ended. */
function orphaned(state: Readonly<TeamState>): TeamRun[] {
  if (!state.ended) throw new TeamError("not_allowed");
  const ids = new Set([...heldRuns(state), ...publicationQueue(state)]);
  return state.runs?.filter((run) => ids.has(run.id)) ?? [];
}

/**
 * For the host's own owner once sharing has ended, when nobody is a member any
 * more: what is left to look at. It takes no Actor and must reach no connection.
 */
export async function endedChanges(share: string): Promise<HeldChange[]> {
  const runs = await transact(share, (state) => structuredClone(orphaned(state).map((run) => ({
    run, revision: published(state, run.id)?.revision ?? 0,
  }))));
  return Promise.all(runs.map(async ({ run, revision }) => {
    const { snapshot } = run;
    let unlisted = false;
    const files = !run.collected || !snapshot ? [] : await resultLinks(snapshot)
      .then((links) => changedFiles(snapshot, resultOf(snapshot).root, links))
      .catch(() => { unlisted = true; return [] as FileChange[]; });
    return {
      tree: run.tree, change: run.id, revision, reason: run.held ?? "requester_removed",
      files: files.filter((file) => TeamPathSchema.safeParse(file.path).success),
      ...(unlisted ? { unlisted: true as const } : {}),
    };
  }));
}

/** One of them, in the version that was shown. For the host's own owner, like `endedChanges`. */
export async function endedRun(share: string, id: string, revision: number): Promise<Snapshot> {
  const run = await transact(share, (state) => structuredClone(endedAt(state, id, revision)));
  if (!run.collected || !run.snapshot) throw new TeamError("not_found");
  return run.snapshot;
}

function endedAt(state: Readonly<TeamState>, id: string, revision: number): TeamRun {
  const run = orphaned(state).find((found) => found.id === id);
  if (!run) throw new TeamError("not_found");
  if ((published(state, id)?.revision ?? 0) !== revision) throw new TeamError("stale");
  return run;
}

/** Throws once that version is no longer there to be looked at. Nothing is awaited. */
export function stillEnded(share: string, id: string, revision: number): void {
  const state = committed(share);
  if (!state) throw new TeamError("not_found");
  endedAt(state, id, revision);
}

/** The owner throws one of those away. Nothing of it is ever applied afterwards. */
export async function discardEnded(share: string, id: string, revision: number): Promise<void> {
  await transact(share, (state) => {
    const run = orphaned(state).find((found) => found.id === id);
    // A repeat of a discard that was already made.
    if (!run && published(state, id)?.state === "discarded") return;
    if (!run) throw new TeamError("not_found");
    if ((published(state, id)?.revision ?? 0) !== revision) throw new TeamError("stale");
    // One that is being written has to come to rest first.
    if (state.applications?.some((found) => found.run === id)) throw new TeamError("unavailable");
    run.held ??= "requester_removed";
    decide(state, id, "discarded");
  });
  await releaseDiscarded(share);
}

/**
 * For whatever publishes: holds a queued run, whole, whose tree did not hold what
 * had just been compared each time it was about to be written. None of it is in.
 */
export function holdUnwritable(share: string, id: string, authority: PreparedPlan["authority"]): Promise<void> {
  return transact(share, (state) => {
    if (!publicationQueue(state).includes(id) || state.applications?.some((found) => found.run === id)) return;
    const run = state.runs!.find((found) => found.id === id)!;
    hold(state, run, lapsed(state, authority) ? "requester_removed" : "unsupported");
  });
}

/**
 * For whatever publishes, in the queue's order and one tree at a time: compares
 * a queued run right before it is applied. Returns the plan to apply, or
 * nothing when the run is not queued or has just been held. `taken` says that
 * the caller is already writing the run's tree.
 */
export async function preparePublication(
  share: string, runId: string, taken = false,
): Promise<PreparedPlan | undefined> {
  const look = (state: Readonly<TeamState>) => publicationQueue(state).includes(runId)
    ? { run: state.runs!.find((run) => run.id === runId)!, entry: published(state, runId) }
    : undefined;
  const seen = await transact(share, (state) => structuredClone(look(state)));
  if (!seen) return undefined;
  const copies = seen.run.snapshot!;
  const plan = await planPublication(runId, copies, resultOf(copies), undefined, taken).catch((error: unknown) => {
    // A tree or a result that is not what it was cannot be written from.
    if (error instanceof TeamError && ["stale", "not_found", "failed", "unsupported"].includes(error.code)) {
      return undefined;
    }
    throw error;
  });
  return transact(share, (state) => {
    const now = look(state);
    if (!now || now.entry?.revision !== seen.entry?.revision) return undefined;
    // Access may have gone while it was being compared.
    const { member, epoch } = now.entry?.by ?? now.run;
    const reason: HeldReason | undefined = lapsed(state, { member, epoch }) ? "requester_removed"
      : !plan ? "unsupported" : plan.status === "hold" ? plan.reason : undefined;
    if (!reason) return { ...(plan as ReadyPlan), authority: { member, epoch } };
    hold(state, now.run, reason, undefined, plan?.conflicts);
    return undefined;
  });
}
