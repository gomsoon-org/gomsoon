/**
 * From an invite link to a member. A link is claimed by one authenticated
 * device, and becomes a membership only when the owner, having compared the
 * number on both screens, approves that device.
 */
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { canApprove, TeamIdSchema, transition, type Actor, type TeamResponse } from "@gomsoon/protocol";
import { TeamError, transact, type TeamErrorCode, type TeamInvite, type TeamState } from "./journal.js";
import { requireOwner } from "./roster.js";

// The protocol's invite lifetime, for telling the owner when a link stops working.
const lifetime = 24 * 60 * 60 * 1000;

const digest = (secret: string) => createHash("sha256").update(secret).digest();

/**
 * Like `transact`, but an error that `update` returns is thrown only after the
 * record is saved: finding an invite expired closes it for good.
 */
async function settle<T>(share: string, update: (state: TeamState) => T | TeamError): Promise<T> {
  const result = await transact(share, update);
  if (result instanceof TeamError) throw result;
  return result;
}

/** A transition to "claim" closes an invite only when its time is up. */
const expired = (invite: TeamInvite, now: number) =>
  invite.state !== "closed" && transition(invite, "claim", invite.claimant ?? "anyone", now).state === "closed";

function close(invite: TeamInvite, code: TeamErrorCode): TeamError {
  invite.state = "closed";
  return new TeamError(code);
}

function ownInvite(state: TeamState, owner: Actor, inviteId: string): TeamInvite {
  requireOwner(state, owner);
  const invite = state.invites.find((i) => i.id === inviteId);
  if (!invite) throw new TeamError("not_found");
  return invite;
}

/** The invite of someone who holds its link. Says nothing to anyone who does not. */
function linked(state: TeamState, inviteId: string, secret: string): TeamInvite {
  const invite = state.invites.find((i) => i.id === inviteId);
  if (!invite || !timingSafeEqual(digest(secret), Buffer.from(invite.secretHash, "hex"))) {
    throw new TeamError("not_allowed");
  }
  return invite;
}

/** A share that does not exist answers like a wrong link. */
const unknown = (error: unknown): never => {
  throw error instanceof TeamError && error.code === "not_found" ? new TeamError("not_allowed") : error;
};

export async function createInvite(owner: Actor): Promise<{ invite: string; secret: string; expiresAt: string }> {
  const invite = randomUUID();
  const secret = randomBytes(32).toString("base64url");
  const issued = await transact(owner.share, (state) => {
    requireOwner(state, owner);
    const now = Date.now();
    state.invites.push({ id: invite, secretHash: digest(secret).toString("hex"), issued: now, state: "open" });
    return now;
  });
  return { invite, secret, expiresAt: new Date(issued + lifetime).toISOString() };
}

/**
 * Records `device`'s request to join and returns the number to compare. The
 * same device gets the same answer again; this admits nobody.
 */
export function enroll(
  share: string, inviteId: string, device: string, name: string, secret: string,
): Promise<string> {
  return settle(share, (state) => {
    // The owner's approval has to be able to name the device.
    if (!TeamIdSchema.safeParse(device).success) throw new TeamError("invalid");
    const now = Date.now();
    const invite = linked(state, inviteId, secret);
    if (state.ended || invite.state === "closed") throw new TeamError("not_allowed");
    if (expired(invite, now)) return close(invite, "expired");
    if (state.members.some((m) => m.device === device && m.state === "active")) {
      throw new TeamError("not_allowed");
    }
    if (invite.state === "open") {
      Object.assign(invite, transition(invite, "claim", device, now), {
        name, code: String(randomInt(1_000_000)).padStart(6, "0"),
      });
    } else if (invite.claimant !== device) {
      throw new TeamError("not_allowed");
    }
    return invite.code!;
  }).catch(unknown);
}

type ClaimStatus = Extract<TeamResponse, { type: "claim" }>["body"];

/** Where the claimant's own request stands. */
export function claimStatus(share: string, inviteId: string, device: string, secret: string): Promise<ClaimStatus> {
  return settle(share, (state): ClaimStatus | TeamError => {
    const invite = linked(state, inviteId, secret);
    if (expired(invite, Date.now())) invite.state = "closed";
    // Returned, so that an expiry found here is still saved.
    if (invite.claimant !== device) return new TeamError("not_allowed");
    if (invite.state === "pending") return { state: "pending", code: invite.code! };
    const member = state.members.find((m) => m.id === invite.member && m.state === "active");
    return member && !state.ended ? { state: "approved", member: member.id } : { state: "closed" };
  }).catch(unknown);
}

/** For the owner: who is waiting on an invite. */
export function claimant(
  owner: Actor, inviteId: string,
): Promise<{ invite: string; device: string; name: string; code: string }> {
  return settle(owner.share, (state) => {
    const invite = ownInvite(state, owner, inviteId);
    if (expired(invite, Date.now())) return close(invite, "expired");
    if (invite.state !== "pending") throw new TeamError("not_found");
    return { invite: inviteId, device: invite.claimant!, name: invite.name!, code: invite.code! };
  });
}

/**
 * The owner's word that the numbers matched for `device`. Returns the member.
 * Approval and membership are saved as one step.
 */
export function approveInvite(owner: Actor, inviteId: string, device: string): Promise<string> {
  return settle(owner.share, (state) => {
    const invite = ownInvite(state, owner, inviteId);
    const now = Date.now();
    const holds = state.members.find((m) => m.device === device && m.state === "active");
    if (invite.state === "closed") {
      // A repeat of the approval that made this member.
      if (holds && holds.id === invite.member) return holds.id;
      throw new TeamError("not_allowed");
    }
    if (!canApprove(invite, device, now)) {
      if (expired(invite, now)) return close(invite, "expired");
      throw new TeamError("stale");
    }
    if (holds) throw new TeamError("not_allowed");
    const member = randomUUID();
    Object.assign(invite, transition(invite, "approve", device, now), { member });
    state.members.push({
      id: member, name: invite.name!, role: "member", device, epoch: 1, state: "active", cleanup: false,
      returnLabel: randomUUID(),
    });
    return member;
  });
}

export async function rejectInvite(owner: Actor, inviteId: string, device: string): Promise<void> {
  await transact(owner.share, (state) => {
    const invite = ownInvite(state, owner, inviteId);
    if (invite.state === "closed") {
      if (invite.member) throw new TeamError("not_allowed");
    } else if ((invite.state === "pending" && invite.claimant === device) || expired(invite, Date.now())) {
      // The claim the owner was shown is tried first: closing it needs no clock.
      invite.state = "closed";
    } else {
      throw new TeamError("stale");
    }
  });
}

/** Closing needs no clock: it is safe at any time. */
export async function cancelInvite(owner: Actor, inviteId: string): Promise<void> {
  await transact(owner.share, (state) => {
    const invite = ownInvite(state, owner, inviteId);
    // Someone already joined with it: removing them is a different act.
    if (invite.member) throw new TeamError("not_allowed");
    invite.state = "closed";
  });
}
