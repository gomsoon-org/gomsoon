import type { ChatSessionProvider } from "@gomsoon/protocol";
import { guestEgress, type Guest } from "./guest.js";

/**
 * Puts a guest to project work in one share, which decides whose approvals its
 * connections use. Until then it reaches nothing, and it can never move to
 * another share.
 */
export async function configureGuest(guest: Guest, shareId: string): Promise<void> {
  guestEgress(guest).bind(shareId);
}

/**
 * Reserves a guest that nothing has used for one provider. No project file or
 * command can then enter it, and it can reach only that provider's hosts.
 * Running the provider's own CLI there is deliberately not offered here.
 */
export async function configureProviderGuest(
  guest: Guest, shareId: string, provider: ChatSessionProvider,
): Promise<void> {
  guestEgress(guest).bindProvider(shareId, provider);
}
