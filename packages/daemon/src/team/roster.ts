/**
 * Who has access to a shared project now, and how access is taken away. The
 * host derives an Actor from the authenticated device; every send, run or
 * binding on that actor's behalf checks it again here.
 */
import { randomUUID } from "node:crypto";
import type { Actor, ChatSessionProvider } from "@gomsoon/protocol";
import { dropShare } from "./egress.js";
import { configureGuest } from "./guest-policy.js";
import { guestEgress, type Guest } from "./guest.js";
import {
  closeJournal, committed, createState, openShares, recordedShares, TeamError, transact, type TeamMember,
  type TeamState,
} from "./journal.js";
import { login, revokeLogin } from "./login.js";
import { providerOrigins } from "./network.js";

/** Whether `actor` may use the host's AI by this record, for use inside `transact`. */
export function permitsAI(state: Readonly<TeamState>, actor: Actor): boolean {
  return permits(state, actor) &&
    (actor.role === "owner" || state.members.find((m) => m.id === actor.member)?.aiAccess === true);
}

/**
 * The check to make right before the host's AI is used, with nothing awaited in
 * between. A withdrawal counts from the moment it is being saved.
 */
export function canRunAI(actor: Actor): boolean {
  const state = committed(actor.share);
  return !!state && permitsAI(state, actor);
}

/** Whether work prepared for `actor` may still go out, given the member's epoch now. */
export function allowed(actor: Actor, epoch: number, active: boolean): boolean {
  return active && actor.epoch === epoch;
}

/** The same question against a share's record, for use inside `transact`. */
export function permits(state: Readonly<TeamState>, actor: Actor): boolean {
  const member = state.members.find((m) => m.id === actor.member);
  return actor.share === state.share && member?.role === actor.role &&
    allowed(actor, member.epoch, !state.ended && member.state === "active");
}

/** Whether the access something was asked with has been taken away since. */
export function lapsed(state: Readonly<TeamState>, asked: { member: string; epoch: number }): boolean {
  const role = state.members.find((m) => m.id === asked.member)?.role;
  return !role || !permits(state, { share: state.share, member: asked.member, role, epoch: asked.epoch });
}

/**
 * The check to make right before handing anything over, with nothing awaited in
 * between. A removal counts from the moment it is being saved.
 */
export function authorized(actor: Actor): boolean {
  const state = committed(actor.share);
  return !!state && permits(state, actor);
}

export function requireOwner(state: Readonly<TeamState>, actor: Actor): void {
  if (actor.role !== "owner" || !permits(state, actor)) throw new TeamError("not_allowed");
}

const actorOf = (share: string, member: TeamMember): Actor =>
  ({ share, member: member.id, role: member.role, epoch: member.epoch });

/** Starts sharing a project, with the host's owner as its first member. */
export async function createShare(
  share: string, owner: { project: string; device: string; name: string }, beforeCommit?: () => void,
): Promise<Actor> {
  const member: TeamMember = {
    id: randomUUID(), name: owner.name, role: "owner", device: owner.device, epoch: 1, state: "active",
    cleanup: false,
  };
  await createState({
    version: 1, share, project: owner.project, ended: false, members: [member], invites: [],
    requests: [], completed: [], publications: [],
  }, beforeCommit);
  return actorOf(share, member);
}

/** Who an authenticated device is in a share, if anyone. */
export async function actorFor(share: string, device: string): Promise<Actor | undefined> {
  try {
    return await transact(share, (state) => {
      const member = state.members.find((m) => m.device === device && m.state === "active");
      return member && !state.ended ? actorOf(share, member) : undefined;
    });
  } catch (error) {
    if (error instanceof TeamError && error.code === "not_found") return undefined;
    throw error;
  }
}

interface Activity {
  member: string;
  cancel: () => void | Promise<void>;
  /** A VM's network, which is cut as soon as access goes. */
  network?: boolean;
  /** The cancel now under way, so that overlapping removals share it. */
  stopping?: Promise<void>;
}

/** What is running or connected for members of each share, by its own cancel handle. */
const activities = new Map<string, Set<Activity>>();
/** What a close could not confirm stopped, to try again. */
const unfinished = new Set<() => Promise<unknown>>();

function register(actor: Actor, activity: Activity): () => void {
  if (!authorized(actor)) throw new TeamError("not_allowed");
  const own = activities.get(actor.share) ?? new Set();
  activities.set(actor.share, own.add(activity));
  return () => void own.delete(activity);
}

function stop(share: string, activity: Activity): Promise<void> {
  return activity.stopping ??= (async () => {
    await activity.cancel();
    activities.get(share)?.delete(activity);
  })().finally(() => { activity.stopping = undefined; });
}

const belonging = (share: string, members: string[]) =>
  [...activities.get(share) ?? []].filter((activity) => members.includes(activity.member));

/**
 * Registers a connection, run or download so that losing access cancels it.
 * Throws when the actor already has none. Returns how to forget it.
 */
export function track(actor: Actor, cancel: Activity["cancel"]): () => void {
  return register(actor, { member: actor.member, cancel });
}

/**
 * Gives a project VM the share's network approvals, only while the actor has
 * access. Losing access ends the VM's network and leaves the VM and its files
 * to the run's own cancel. Returns how to forget a VM that is closed.
 */
export async function bindGuest(
  actor: Actor, guest: Guest, asked?: (origin: string) => (() => void) | undefined,
): Promise<() => void> {
  if (!authorized(actor)) throw new TeamError("not_allowed");
  // Nothing runs between the check, the binding and the registration.
  const bound = configureGuest(guest, actor.share);
  if (asked) guestEgress(guest).asked = asked;
  const forget = register(actor, {
    member: actor.member, network: true, cancel: () => guestEgress(guest).end(actor.share),
  });
  await bound.catch((error) => {
    forget();
    throw error;
  });
  return forget;
}

/**
 * Signs the actor in to their own provider account, only while they have
 * access. Nothing runs between the check and the start of the sign-in, so a
 * later removal finds it and ends it.
 */
export async function memberLogin(actor: Actor, provider: ChatSessionProvider): Promise<"ready" | "unavailable"> {
  if (!authorized(actor)) throw new TeamError("not_allowed");
  return login({ share: actor.share, member: actor.member, provider });
}

const providers = Object.keys(providerOrigins) as ChatSessionProvider[];

const signOuts = (share: string, members: string[]) => members.flatMap((member) =>
  providers.map((provider) => () => revokeLogin({ share, member, provider })));

/**
 * Stops what members who lost access still have going. Rejects when something
 * could not be confirmed stopped; calling again retries, and nothing is given
 * back meanwhile.
 */
async function release(share: string, members: string[], ended: boolean): Promise<void> {
  const jobs = belonging(share, members).map((activity) => stop(share, activity));
  if (ended) jobs.push(dropShare(share));
  jobs.push(...signOuts(share, members).map((signOut) => signOut()));
  const results = await Promise.allSettled(jobs);
  if (results.some((result) => result.status === "rejected")) throw new TeamError("unavailable");
  await transact(share, (state) => {
    for (const member of state.members) if (members.includes(member.id)) member.cleanup = false;
  });
}

/** Runs what a close left, keeping what fails again. */
function retire(jobs: (() => Promise<unknown>)[]): Promise<unknown>[] {
  return [...new Set([...unfinished, ...jobs])].map(async (job) => {
    unfinished.delete(job);
    try {
      await job();
    } catch (error) {
      unfinished.add(job);
      throw error;
    }
  });
}

/**
 * For the host itself, which needs no Actor for it: retries the cleanup that
 * one share, or every share, still has recorded. It can only take away.
 */
export async function finishCleanup(share?: string): Promise<void> {
  const shares = share === undefined ? await recordedShares() : [share];
  const results = await Promise.allSettled([...retire([]), ...shares.map(async (id) => {
    const left = await transact(id, (state) => ({
      members: state.members.filter((m) => m.cleanup).map((m) => m.id), ended: state.ended,
    }));
    if (left.members.length) await release(id, left.members, left.ended);
  })]);
  if (results.some((result) => result.status === "rejected")) throw new TeamError("unavailable");
}

/** Saves a loss of access and then releases what it covered, even if saving failed. */
async function revoke(share: string, decide: (state: TeamState) => { members: string[]; ended: boolean }) {
  let decided: { members: string[]; ended: boolean } | undefined;
  try {
    await transact(share, (state) => {
      decided = decide(state);
      // Network access does not wait for the disk.
      for (const activity of belonging(share, decided.members)) {
        if (activity.network) void stop(share, activity).catch(() => {});
      }
    });
  } catch (error) {
    // A failed save is what to report, whatever the cleanup then does.
    if (decided) await release(share, decided.members, decided.ended).catch(() => {});
    throw error;
  }
  await release(share, decided!.members, decided!.ended);
}

function withdraw(state: TeamState, member: TeamMember, as: "left" | "removed") {
  member.state = as;
  member.epoch++;
  member.cleanup = true;
  member.aiAccess = false;
  for (const invite of state.invites) if (invite.claimant === member.device) invite.state = "closed";
}

/** Also retries the cleanup of a member who is already gone. */
export function removeMember(owner: Actor, member: string): Promise<void> {
  return revoke(owner.share, (state) => {
    requireOwner(state, owner);
    const target = state.members.find((m) => m.id === member);
    if (!target || target.role === "owner") throw new TeamError("not_allowed");
    if (target.state === "active") withdraw(state, target, "removed");
    return { members: [member], ended: false };
  });
}

/** A member's own removal. The owner ends the share instead. */
export function leave(actor: Actor): Promise<void> {
  return revoke(actor.share, (state) => {
    const target = state.members.find((m) => m.id === actor.member);
    if (!target || target.role === "owner") throw new TeamError("not_allowed");
    if (permits(state, actor)) withdraw(state, target, "left");
    // A repeat of the leave that raised the epoch.
    else if (target.state !== "left" || target.epoch !== actor.epoch + 1) throw new TeamError("not_allowed");
    return { members: [target.id], ended: false };
  });
}

/** Ends every invite and membership. The record stays, and the ID is not reused. */
export function endShare(owner: Actor): Promise<void> {
  return revoke(owner.share, (state) => {
    if (!state.ended) {
      requireOwner(state, owner);
      state.ended = true;
      for (const member of state.members) {
        if (member.role === "member" && member.state === "active") member.state = "removed";
        member.epoch++;
        member.cleanup = true;
        member.aiAccess = false;
      }
      for (const invite of state.invites) invite.state = "closed";
    } else if (owner.role !== "owner" || owner.share !== state.share ||
        !state.members.some((m) => m.id === owner.member && m.role === "owner")) {
      throw new TeamError("not_allowed");
    }
    return { members: state.members.map((m) => m.id), ended: true };
  });
}

/**
 * For the daemon's shutdown. Nothing new starts from the call on. Then what is
 * running is cancelled, sign-ins and network approvals are retired, and the
 * record is written out. Rejects what could not be; calling again retries it.
 */
export async function closeTeam(): Promise<void> {
  const shares = openShares();
  const saved = closeJournal();
  const jobs = [...activities].flatMap(([share, own]) => [...own].map((activity) => () => stop(share, activity)));
  for (const state of shares) {
    jobs.push(() => dropShare(state.share), ...signOuts(state.share, state.members.map((m) => m.id)));
  }
  const [record, ...results] = await Promise.allSettled([saved, ...retire(jobs)]);
  if (record!.status === "rejected") throw record!.reason;
  if (results.some((result) => result.status === "rejected")) throw new TeamError("unavailable");
}
