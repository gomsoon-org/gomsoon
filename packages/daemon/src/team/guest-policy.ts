import { guestEgress, type Guest } from "./guest.js";

/**
 * Puts a guest in one share, which decides whose approvals its connections use.
 * Until then it reaches nothing, and it can never move to another share.
 */
export async function configureGuest(guest: Guest, shareId: string): Promise<void> {
  guestEgress(guest).bind(shareId);
}
