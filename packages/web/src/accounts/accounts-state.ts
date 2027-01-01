import {
  AccountsStateSchema,
  extractAccountWeeklyReset,
  type AccountOnboardingSession,
  type AccountOnboardingStatus,
  type AccountsState,
  type ProviderAccount,
  type ProviderAccountPolicy,
  type ProviderId,
  type UpdateProviderAccountPatch,
  type UsageAccount,
  type UsageWindow,
} from "@gomsoon/protocol";

export type AccountBadgeKind =
  | "active"
  | "ready"
  | "cooldown"
  | "reauth_required"
  | "authenticating"
  | "disabled";

export const ACCOUNT_BADGE_LABELS: Record<AccountBadgeKind, string> = {
  active: "Active",
  ready: "Ready",
  cooldown: "Cooldown",
  reauth_required: "Re-login needed",
  authenticating: "Signing in…",
  disabled: "Disabled",
};

export function createEmptyAccountsState(): AccountsState {
  return AccountsStateSchema.parse({});
}

function isCoolingDown(account: ProviderAccount, nowMs: number): boolean {
  if (account.status !== "cooldown") return false;
  // Like the turn router, treats a cooldown without an end time as already over.
  return account.cooldownUntil !== null && Date.parse(account.cooldownUntil) > nowMs;
}

/** Enabled and usable now. An elapsed cooldown counts: the daemon restores it on the next turn. */
export function isAccountUsable(account: ProviderAccount, nowMs: number): boolean {
  if (!account.enabled) return false;
  return (
    account.status === "ready" ||
    (account.status === "cooldown" && !isCoolingDown(account, nowMs))
  );
}

/** With auto-fallback off, only the highest-priority enabled account may run. */
export function getEligibleAccounts(
  accounts: readonly ProviderAccount[],
  autoFallbackEnabled: boolean,
): ProviderAccount[] {
  const enabled = accounts.filter((account) => account.enabled);
  return autoFallbackEnabled ? enabled : enabled.slice(0, 1);
}

/**
 * The account the daemon would run next. Mirrors the turn router: with auto-fallback off, only the
 * highest-priority enabled account is eligible, so no lower account becomes active in its place.
 */
export function deriveActiveAccountId(
  accounts: readonly ProviderAccount[],
  nowMs: number,
  autoFallbackEnabled = true,
): string | null {
  const eligible = getEligibleAccounts(accounts, autoFallbackEnabled);
  return eligible.find((account) => isAccountUsable(account, nowMs))?.id ?? null;
}

export function deriveAccountBadge(
  account: ProviderAccount,
  activeAccountId: string | null,
  nowMs: number,
): AccountBadgeKind {
  if (!account.enabled) return "disabled";
  if (account.status === "authenticating") return "authenticating";
  if (account.status === "reauth_required") return "reauth_required";
  if (isCoolingDown(account, nowMs)) return "cooldown";
  return account.id === activeAccountId ? "active" : "ready";
}

export function formatRemainingCooldown(cooldownUntil: string, nowMs: number): string {
  const totalSec = Math.ceil((Date.parse(cooldownUntil) - nowMs) / 1000);
  if (totalSec <= 0) return "ready";
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`;
  return `${secs}s`;
}

export function formatWeeklyResetRemaining(resetsAt: number, nowMs: number): string {
  const totalMin = Math.ceil((resetsAt - nowMs) / 60_000);
  if (totalMin <= 0) return "<1m";
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

export function buildWeeklyWindowsMap(
  usageAccounts: readonly UsageAccount[] | undefined,
  provider: ProviderId,
): Map<string, readonly UsageWindow[]> | undefined {
  if (!usageAccounts?.length) return undefined;
  const map = new Map<string, readonly UsageWindow[]>();
  for (const item of usageAccounts) {
    if (item.provider === provider && item.windows.length > 0) {
      map.set(item.accountId, item.windows);
    }
  }
  return map.size > 0 ? map : undefined;
}

export function formatAccountWeeklyResetLabel(
  weeklyWindows: ReadonlyMap<string, readonly UsageWindow[]> | undefined,
  accountId: string,
  nowMs: number,
  compact = false,
): string | null {
  if (!weeklyWindows) return null;
  const summary = extractAccountWeeklyReset(weeklyWindows.get(accountId) ?? [], nowMs);
  if (summary.resetsAt === null) return null;
  const remaining = formatWeeklyResetRemaining(summary.resetsAt, nowMs);
  if (compact) {
    return summary.exhausted ? `0% · ${remaining}` : remaining;
  }
  return summary.exhausted
    ? `Weekly 0% · resets in ${remaining}`
    : `Weekly resets in ${remaining}`;
}

/** Ignores out-of-order snapshots. `force` is for `hello`, which is authoritative after a reconnect. */
export function applyIncomingAccountsState(
  current: AccountsState,
  incoming: AccountsState,
  options: { force?: boolean } = {},
): AccountsState {
  return options.force || incoming.version > current.version ? incoming : current;
}

function withAccounts(
  state: AccountsState,
  provider: ProviderId,
  update: (accounts: ProviderAccount[]) => ProviderAccount[],
): AccountsState {
  const pool = state.providers[provider];
  return {
    ...state,
    providers: {
      ...state.providers,
      [provider]: { ...pool, accounts: update(pool.accounts) },
    },
  };
}

/** Requested order first, limited to accounts that still exist, then any the request did not know. */
export function mergeAccountOrder(
  currentIds: readonly string[],
  requestedIds: readonly string[],
): string[] {
  const requested = requestedIds.filter((id) => currentIds.includes(id));
  return [...requested, ...currentIds.filter((id) => !requested.includes(id))];
}

export function reorderAccounts(
  state: AccountsState,
  provider: ProviderId,
  orderedIds: readonly string[],
): AccountsState {
  return withAccounts(state, provider, (accounts) => {
    const byId = new Map(accounts.map((account) => [account.id, account]));
    return mergeAccountOrder([...byId.keys()], orderedIds).map((id) => byId.get(id)!);
  });
}

export function setWorkspaceAccountOrder(
  state: AccountsState,
  provider: ProviderId,
  workspaceKey: string,
  orderedIds: readonly string[],
): AccountsState {
  const pool = state.providers[provider];
  const currentIds = pool.accounts.map((account) => account.id);
  const merged = mergeAccountOrder(currentIds, orderedIds);
  return {
    ...state,
    providers: {
      ...state.providers,
      [provider]: {
        ...pool,
        workspaceOrders: {
          ...pool.workspaceOrders,
          [workspaceKey]: merged,
        },
      },
    },
  };
}

export function clearWorkspaceAccountOrder(
  state: AccountsState,
  provider: ProviderId,
  workspaceKey: string,
): AccountsState {
  const pool = state.providers[provider];
  if (!Object.prototype.hasOwnProperty.call(pool.workspaceOrders, workspaceKey)) {
    return state;
  }
  const nextOrders = { ...pool.workspaceOrders };
  delete nextOrders[workspaceKey];
  return {
    ...state,
    providers: {
      ...state.providers,
      [provider]: {
        ...pool,
        workspaceOrders: nextOrders,
      },
    },
  };
}

export function applyPolicyPatch(
  state: AccountsState,
  provider: ProviderId,
  patch: Partial<ProviderAccountPolicy>,
): AccountsState {
  const pool = state.providers[provider];
  return {
    ...state,
    providers: {
      ...state.providers,
      [provider]: { ...pool, policy: { ...pool.policy, ...patch } },
    },
  };
}

export function applyAccountPatch(
  state: AccountsState,
  provider: ProviderId,
  accountId: string,
  patch: UpdateProviderAccountPatch,
): AccountsState {
  return withAccounts(state, provider, (accounts) =>
    accounts.map((account) => (account.id === accountId ? { ...account, ...patch } : account)),
  );
}

/** Applies a single-account HTTP response unless a newer broadcast already replaced it. */
export function applyAccountUpdate(state: AccountsState, updated: ProviderAccount): AccountsState {
  return withAccounts(state, updated.provider, (accounts) =>
    accounts.map((account) =>
      account.id === updated.id && Date.parse(updated.updatedAt) >= Date.parse(account.updatedAt)
        ? updated
        : account,
    ),
  );
}

export function removeAccount(
  state: AccountsState,
  provider: ProviderId,
  accountId: string,
): AccountsState {
  const pool = state.providers[provider];
  const nextWorkspaceOrders: Record<string, string[]> = {};
  for (const [key, order] of Object.entries(pool.workspaceOrders)) {
    nextWorkspaceOrders[key] = order.filter((id) => id !== accountId);
  }
  return {
    ...state,
    providers: {
      ...state.providers,
      [provider]: {
        ...pool,
        accounts: pool.accounts.filter((account) => account.id !== accountId),
        workspaceOrders: nextWorkspaceOrders,
      },
    },
  };
}

const SESSION_PROGRESS: Record<AccountOnboardingStatus, number> = {
  pending: 0,
  awaiting_user: 1,
  verifying: 2,
  succeeded: 3,
  failed: 3,
  cancelled: 3,
  timed_out: 3,
};

/** HTTP responses and WebSocket events race, so an older or less advanced copy never wins. */
export function upsertOnboardingSession(
  sessions: readonly AccountOnboardingSession[],
  incoming: AccountOnboardingSession,
): AccountOnboardingSession[] {
  const existing = sessions.find((session) => session.sessionId === incoming.sessionId);
  if (!existing) return [...sessions, incoming];
  const ageDiff = Date.parse(incoming.updatedAt) - Date.parse(existing.updatedAt);
  const isStale =
    ageDiff < 0 ||
    (ageDiff === 0 && SESSION_PROGRESS[incoming.status] < SESSION_PROGRESS[existing.status]);
  if (isStale) return [...sessions];
  return sessions.map((session) =>
    session.sessionId === incoming.sessionId ? incoming : session,
  );
}

export function listActiveOnboardingSessions(
  sessions: readonly AccountOnboardingSession[],
  provider: ProviderId,
): AccountOnboardingSession[] {
  return sessions.filter(
    (session) => session.provider === provider && SESSION_PROGRESS[session.status] < 3,
  );
}

/** The provider's most recent sign-in, when it ended in failure. A later attempt supersedes it. */
export function getFailedOnboardingSession(
  sessions: readonly AccountOnboardingSession[],
  provider: ProviderId,
): AccountOnboardingSession | null {
  const latest = sessions
    .filter((session) => session.provider === provider)
    .reduce<AccountOnboardingSession | null>(
      (best, session) =>
        !best || Date.parse(session.startedAt) >= Date.parse(best.startedAt) ? session : best,
      null,
    );
  return latest && (latest.status === "failed" || latest.status === "timed_out") ? latest : null;
}
