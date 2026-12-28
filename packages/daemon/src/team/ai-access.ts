/**
 * Who may use the host's AI in a shared project: the owner, and each member the
 * owner has said so of. It is apart from membership, which it never changes, and
 * it is denied until granted.
 */
import type { Actor, TeamProviderCatalog } from "@gomsoon/protocol";
import { hostCatalogs } from "./host-ai.js";
import { committed, TeamError, transact } from "./journal.js";
import { permits, permitsAI, requireOwner } from "./roster.js";
import { interruptMemberAI, stopMemberAI } from "./turns.js";

/**
 * Prepares a change of a member's permission by the owner. Call it as the
 * request arrives: a grant prepared before a withdrawal is refused after it.
 * Running the change again only makes it again, so the caller sees to it that a
 * repeated request does not.
 */
export function aiChange(owner: Actor, member: string, allowed: boolean): () => Promise<void> {
  const epochNow = committed(owner.share)?.members.find((m) => m.id === member)?.aiEpoch ?? 0;
  return async () => {
    let taken = false;
    try {
      await transact(owner.share, (state) => {
        requireOwner(state, owner);
        const target = state.members.find((m) => m.id === member);
        if (!target) throw new TeamError("not_found");
        if (target.role === "owner" || (allowed && target.state !== "active")) throw new TeamError("not_allowed");
        if (allowed && (target.aiEpoch ?? 0) !== epochNow) throw new TeamError("stale");
        target.aiAccess = allowed;
        if (!allowed) {
          target.aiEpoch = (target.aiEpoch ?? 0) + 1;
          taken = true;
          // Signal before the first disk write, even when that write will fail.
          interruptMemberAI(owner.share, member);
        }
      });
    } catch (error) {
      // The permission is gone although its save failed, so the jobs stop too. The failed save is what to report.
      if (taken) await stopMemberAI(owner.share, member).catch(() => {});
      throw error;
    }
    if (taken) {
      await stopMemberAI(owner.share, member).catch(() => {
        throw new TeamError("unavailable");
      });
    }
  };
}

/**
 * A member's permission as it is now, for that member or the owner. The host's
 * models go only to a member who reads their own and may use them.
 */
export async function readAI(
  actor: Actor, member = actor.member,
): Promise<{ member: string; allowed: boolean; catalogs: TeamProviderCatalog[] }> {
  const look = () => {
    const state = committed(actor.share);
    if (!state || !permits(state, actor)) throw new TeamError("not_allowed");
    if (member !== actor.member) requireOwner(state, actor);
    const target = state.members.find((m) => m.id === member);
    if (!target) throw new TeamError("not_found");
    return permitsAI(state, { share: state.share, member, role: target.role, epoch: target.epoch });
  };
  const catalogs = look() && member === actor.member ? await hostCatalogs(actor.share) : [];
  // Asked again: it may have been taken back while the models were being listed.
  const allowed = look();
  return { member, allowed, catalogs: allowed ? catalogs : [] };
}
