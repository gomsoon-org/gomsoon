import type {
  AccountOnboardingSession,
  AccountsSnapshotResponse,
  AccountsState,
  OAuthLoginMode,
  ProviderAccount,
  ProviderAccountPolicy,
  ProviderId,
  RemoveProviderAccountResponse,
  UpdateProviderAccountPatch,
} from "@gomsoon/protocol";
import {
  applyAccountPatch,
  applyAccountUpdate,
  applyIncomingAccountsState,
  applyPolicyPatch,
  clearWorkspaceAccountOrder,
  createEmptyAccountsState,
  mergeAccountOrder,
  removeAccount,
  reorderAccounts,
  setWorkspaceAccountOrder,
  upsertOnboardingSession,
} from "./accounts-state";

export interface AccountsApi {
  fetchAccounts(): Promise<AccountsSnapshotResponse>;
  discoverDefaultAccounts(provider: ProviderId): Promise<AccountsState>;
  updatePolicy(provider: ProviderId, patch: Partial<ProviderAccountPolicy>): Promise<AccountsState>;
  reorderAccounts(provider: ProviderId, accountIds: string[]): Promise<AccountsState>;
  setWorkspaceAccountOrder(
    provider: ProviderId,
    workspaceKey: string,
    accountIds: string[],
  ): Promise<AccountsState>;
  clearWorkspaceAccountOrder(provider: ProviderId, workspaceKey: string): Promise<AccountsState>;
  updateAccount(
    provider: ProviderId,
    accountId: string,
    patch: UpdateProviderAccountPatch,
  ): Promise<ProviderAccount>;
  resetCooldown(provider: ProviderId, accountId: string): Promise<ProviderAccount>;
  removeAccount(provider: ProviderId, accountId: string): Promise<RemoveProviderAccountResponse>;
  startOnboarding(input: {
    provider: ProviderId;
    mode: OAuthLoginMode;
    label?: string;
  }): Promise<AccountOnboardingSession>;
  startReauth(provider: ProviderId, accountId: string): Promise<AccountOnboardingSession>;
  submitOnboardingInput(sessionId: string, input: string): Promise<AccountOnboardingSession>;
  cancelOnboarding(sessionId: string): Promise<AccountOnboardingSession>;
}

export interface AccountsStoreSnapshot {
  /** False until the daemon has sent a first snapshot, so callers never show a false empty state. */
  hydrated: boolean;
  accounts: AccountsState;
  onboardingSessions: readonly AccountOnboardingSession[];
  removingAccountIds: ReadonlySet<string>;
  error: string | null;
  notice: string | null;
}

type OptimisticChange = (state: AccountsState) => AccountsState;

/**
 * Daemon account state shared by every view. Daemon snapshots stay authoritative; local edits are
 * layered on top until their request settles, so a failed edit reverts by itself. Mutations report
 * failure through `snapshot.error` and resolve to whether they succeeded.
 */
export function createAccountsStore(api: AccountsApi) {
  let authoritative = createEmptyAccountsState();
  let hydrated = false;
  let sessions: AccountOnboardingSession[] = [];
  let optimisticChanges: OptimisticChange[] = [];
  let removingAccountIds: ReadonlySet<string> = new Set();
  let dismissedSessionIds: ReadonlySet<string> = new Set();
  let error: string | null = null;
  let loadError: string | null = null;
  let notice: string | null = null;
  // Edits go out one at a time so quick repeated toggles reach the daemon in click order.
  let editQueue: Promise<unknown> = Promise.resolve();

  const buildSnapshot = (): AccountsStoreSnapshot => ({
    hydrated,
    accounts: optimisticChanges.reduce((state, change) => change(state), authoritative),
    onboardingSessions: sessions.filter((s) => !dismissedSessionIds.has(s.sessionId)),
    removingAccountIds,
    error: error ?? loadError,
    notice,
  });
  let snapshot = buildSnapshot();
  const listeners = new Set<() => void>();
  const publish = () => {
    snapshot = buildSnapshot();
    for (const listener of listeners) listener();
  };

  const receiveAccounts = (incoming: AccountsState, options?: { force?: boolean }) => {
    authoritative = applyIncomingAccountsState(authoritative, incoming, options);
    hydrated = true;
    loadError = null;
    publish();
  };

  const receiveSession = (session: AccountOnboardingSession) => {
    sessions = upsertOnboardingSession(sessions, session);
    publish();
  };

  const clearMessages = () => {
    error = null;
    loadError = null;
    notice = null;
  };

  const run = async (action: () => Promise<void>): Promise<boolean> => {
    try {
      await action();
      return true;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return false;
    } finally {
      publish();
    }
  };

  const attempt = (action: () => Promise<void>): Promise<boolean> => {
    clearMessages();
    publish();
    return run(action);
  };

  const edit = (change: OptimisticChange, request: () => Promise<void>): Promise<boolean> => {
    // Cleared here, not when the queued request starts, so it cannot wipe an earlier edit's error.
    clearMessages();
    optimisticChanges = [...optimisticChanges, change];
    const queued = editQueue.then(() =>
      run(async () => {
        try {
          await request();
        } finally {
          optimisticChanges = optimisticChanges.filter((entry) => entry !== change);
        }
      }),
    );
    editQueue = queued;
    publish();
    return queued;
  };

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: (): AccountsStoreSnapshot => snapshot,
    // Use confirmed changes only. Other providers and pending edits cannot affect agy discovery.
    getAgyCatalogKey(): string {
      const { accounts, policy } = authoritative.providers.antigravity;
      return JSON.stringify([
        policy.autoFallbackEnabled,
        accounts.filter((a) => a.enabled).map((a) => [a.id, a.status, a.accountHint]),
      ]);
    },

    receiveHello(hello: AccountsSnapshotResponse): void {
      sessions = [...hello.onboardingSessions];
      receiveAccounts(hello.accounts, { force: true });
    },
    receiveAccounts: (incoming: AccountsState): void => receiveAccounts(incoming),
    receiveSession,

    /** HTTP fallback for when Settings opens before the WebSocket `hello` arrives. */
    async load(): Promise<void> {
      try {
        const loaded = await api.fetchAccounts();
        for (const session of loaded.onboardingSessions) {
          sessions = upsertOnboardingSession(sessions, session);
        }
        receiveAccounts(loaded.accounts);
      } catch (err) {
        // A remote client may not read this endpoint, yet still gets its snapshot from `hello`.
        if (hydrated) return;
        loadError = err instanceof Error ? err.message : String(err);
        publish();
      }
    },

    updatePolicy: (provider: ProviderId, patch: Partial<ProviderAccountPolicy>) =>
      edit(
        (state) => applyPolicyPatch(state, provider, patch),
        async () => receiveAccounts(await api.updatePolicy(provider, patch)),
      ),

    reorder: (provider: ProviderId, orderedIds: readonly string[]) =>
      edit(
        (state) => reorderAccounts(state, provider, orderedIds),
        async () => {
          // The daemon rejects partial lists, and accounts may have changed since the drag started.
          const currentIds = authoritative.providers[provider].accounts.map((a) => a.id);
          receiveAccounts(
            await api.reorderAccounts(provider, mergeAccountOrder(currentIds, orderedIds)),
          );
        },
      ),

    setWorkspaceOrder: (
      provider: ProviderId,
      workspaceKey: string,
      orderedIds: readonly string[],
    ) =>
      edit(
        (state) => setWorkspaceAccountOrder(state, provider, workspaceKey, orderedIds),
        async () => {
          const currentIds = authoritative.providers[provider].accounts.map((a) => a.id);
          receiveAccounts(
            await api.setWorkspaceAccountOrder(
              provider,
              workspaceKey,
              mergeAccountOrder(currentIds, orderedIds),
            ),
          );
        },
      ),

    clearWorkspaceOrder: (provider: ProviderId, workspaceKey: string) =>
      edit(
        (state) => clearWorkspaceAccountOrder(state, provider, workspaceKey),
        async () =>
          receiveAccounts(await api.clearWorkspaceAccountOrder(provider, workspaceKey)),
      ),

    updateAccount: (provider: ProviderId, accountId: string, patch: UpdateProviderAccountPatch) =>
      edit(
        (state) => applyAccountPatch(state, provider, accountId, patch),
        async () => {
          const updated = await api.updateAccount(provider, accountId, patch);
          authoritative = applyAccountUpdate(authoritative, updated);
        },
      ),

    retryCooldown: (provider: ProviderId, accountId: string) =>
      attempt(async () => {
        const updated = await api.resetCooldown(provider, accountId);
        authoritative = applyAccountUpdate(authoritative, updated);
      }),

    /** Not optimistic: signing out can take seconds and the daemon keeps the account until then. */
    async remove(provider: ProviderId, accountId: string): Promise<boolean> {
      removingAccountIds = new Set([...removingAccountIds, accountId]);
      return attempt(async () => {
        try {
          const result = await api.removeAccount(provider, accountId);
          authoritative = removeAccount(authoritative, provider, accountId);
          if (result.logoutError) {
            notice = `Account removed, but the CLI sign-out reported: ${result.logoutError}`;
          }
        } finally {
          removingAccountIds = new Set([...removingAccountIds].filter((id) => id !== accountId));
        }
      });
    },

    discoverDefault: (provider: ProviderId) =>
      attempt(async () => {
        const found = await api.discoverDefaultAccounts(provider);
        receiveAccounts(found);
        if (!found.providers[provider].accounts.some((a) => a.kind === "default_cli")) {
          notice = "No signed-in default CLI account was found on this machine.";
        }
      }),

    startOnboarding: (input: { provider: ProviderId; mode: OAuthLoginMode; label?: string }) =>
      attempt(async () => receiveSession(await api.startOnboarding(input))),
    startReauth: (provider: ProviderId, accountId: string) =>
      attempt(async () => receiveSession(await api.startReauth(provider, accountId))),
    submitOnboardingInput: (sessionId: string, input: string) =>
      attempt(async () => receiveSession(await api.submitOnboardingInput(sessionId, input))),
    cancelOnboarding: (sessionId: string) =>
      attempt(async () => receiveSession(await api.cancelOnboarding(sessionId))),

    dismissSession(sessionId: string): void {
      // Remembered by ID because the daemon resends finished sessions in every `hello`.
      // Older attempts for that provider go too, or their failures would surface in its place.
      const provider = sessions.find((session) => session.sessionId === sessionId)?.provider;
      const failedIds = sessions
        .filter((s) => s.provider === provider && (s.status === "failed" || s.status === "timed_out"))
        .map((s) => s.sessionId);
      dismissedSessionIds = new Set([...dismissedSessionIds, ...failedIds]);
      publish();
    },
    dismissMessage(): void {
      clearMessages();
      publish();
    },
  };
}

export type AccountsStore = ReturnType<typeof createAccountsStore>;
