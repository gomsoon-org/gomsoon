import type {
  AccountSwitchedNotice,
  ChatMessage,
  ChatSessionState,
  ProviderAccount,
  ProviderAccountsPool,
  ProviderId,
} from "@gomsoon/protocol";
import type { AccountsStore } from "./accounts-store";
import { deriveActiveAccountId, getEligibleAccounts } from "./accounts-state";

export type HeaderAccount =
  | { kind: "active"; accountId: string; label: string }
  | { kind: "waiting"; accountId: string; label: string; until: string }
  | { kind: "none"; accountId: null; label: string };

/**
 * The account the chat header names. A running turn keeps the account it started on, even if the
 * order changes meanwhile; an idle chat shows the one its next turn would use.
 */
export function describeHeaderAccount(
  session: Pick<ChatSessionState, "status" | "activeAccountId" | "quotaWait">,
  pool: ProviderAccountsPool,
  nowMs: number,
): HeaderAccount {
  const { accounts, policy } = pool;
  if (accounts.length === 0) return { kind: "none", accountId: null, label: "No accounts" };
  const find = (id: string | null | undefined) => accounts.find((account) => account.id === id);

  const wait = session.quotaWait;
  if (wait?.targetAccountId) {
    return {
      kind: "waiting",
      accountId: wait.targetAccountId,
      label: find(wait.targetAccountId)?.label ?? wait.targetAccountLabel,
      until: wait.resumeAt,
    };
  }

  const isRunning = session.status === "running" || session.status === "waiting_permission";
  const active =
    (isRunning ? find(session.activeAccountId) : undefined) ??
    find(deriveActiveAccountId(accounts, nowMs, policy.autoFallbackEnabled));
  if (active) return { kind: "active", accountId: active.id, label: active.label };

  const next = findEarliestCooldown(accounts, policy.autoFallbackEnabled);
  if (next) {
    return { kind: "waiting", accountId: next.id, label: next.label, until: next.cooldownUntil };
  }
  return { kind: "none", accountId: null, label: "No account ready" };
}

function findEarliestCooldown(accounts: readonly ProviderAccount[], autoFallbackEnabled: boolean) {
  return getEligibleAccounts(accounts, autoFallbackEnabled)
    .flatMap((account) =>
      account.status === "cooldown" && account.cooldownUntil !== null
        ? [{ ...account, cooldownUntil: account.cooldownUntil }]
        : [],
    )
    .sort((a, b) => Date.parse(a.cooldownUntil) - Date.parse(b.cooldownUntil))[0];
}

/**
 * Messages carry no turn ID, so a switch goes under the last message that started before it, which
 * is the reply that was running. Switches from before the first loaded message are left out.
 */
export function groupSwitchesByMessage(
  messages: readonly ChatMessage[],
  switches: readonly AccountSwitchedNotice[] | undefined,
): Map<string, AccountSwitchedNotice[]> {
  const groups = new Map<string, AccountSwitchedNotice[]>();
  for (const notice of switches ?? []) {
    const switchedAt = Date.parse(notice.timestamp);
    const message = messages.findLast((m) => Date.parse(m.timestamp) <= switchedAt);
    if (!message) continue;
    groups.set(message.id, [...(groups.get(message.id) ?? []), notice]);
  }
  return groups;
}

const SWITCH_REASONS: Record<AccountSwitchedNotice["reason"], string> = {
  quota_exhausted: "quota limit reached",
  auth_expired: "sign-in expired",
};

const SWITCH_CONTINUITY: Record<AccountSwitchedNotice["continuityMode"], string> = {
  native_resume: "Session resumed.",
  context_handoff: "Chat history carried over.",
};

/** The whole notice as plain text, for screen readers. */
export function announceAccountSwitch(notice: AccountSwitchedNotice): string {
  return `Switched from ${notice.fromAccountLabel} to ${notice.toAccountLabel}: ${describeAccountSwitch(notice)}`;
}

export function describeAccountSwitch(notice: AccountSwitchedNotice): string {
  return `${SWITCH_REASONS[notice.reason]}. ${SWITCH_CONTINUITY[notice.continuityMode]}`;
}

/** Resolves to an error message, or null once the daemon made the account ready again. */
export async function retryAccount(
  store: Pick<AccountsStore, "retryCooldown" | "getSnapshot" | "dismissMessage">,
  provider: ProviderId,
  accountId: string,
): Promise<string | null> {
  if (await store.retryCooldown(provider, accountId)) return null;
  const { error } = store.getSnapshot();
  // The chat shows this error itself, so Settings must not show it again later.
  store.dismissMessage();
  return error ?? "the daemon did not accept the retry";
}
