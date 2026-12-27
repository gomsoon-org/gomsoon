/**
 * Whose sign-in a provider runtime holds: one member of one share, for one
 * provider. Nothing is ever shared between two of these, and there is no
 * fallback to the host's own accounts.
 */
export interface Identity {
  share: string;
  member: string;
  provider: string;
}

const part = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const complete = (who: Identity) =>
  [who.share, who.member, who.provider].every((value) => typeof value === "string" && part.test(value));

/** A map key that no other identity can have. */
export function identityKey(who: Identity): string {
  if (!complete(who)) throw new Error("Invalid identity");
  return JSON.stringify([who.share, who.member, who.provider]);
}

/** The ids of the rows that belong to exactly this identity. */
export function ownedIds(who: Identity, rows: (Identity & { id: string })[]): string[] {
  if (!complete(who)) return [];
  return rows
    .filter((row) => row.share === who.share && row.member === who.member && row.provider === who.provider)
    .map((row) => row.id);
}
