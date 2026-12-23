import { useEffect, useState, useSyncExternalStore } from "react";
import { createEmptyAccountsState } from "./accounts-state";
import type { AccountsStore } from "./accounts-store";
import { ProvidersAccountsPanel, type ProvidersAccountsPanelProps } from "./ProvidersAccountsPanel";

type ViewProps = Pick<
  ProvidersAccountsPanelProps,
  | "activeProvider"
  | "unavailableReason"
  | "highlightedControlId"
  | "cliSettingsNode"
  | "cliSummaryBadge"
  | "cliOpen"
  | "onCliOpenChange"
  | "onSelectProvider"
>;

const NO_ACCOUNTS = createEmptyAccountsState();

/** Connects the panel to the shared accounts store and keeps cooldown countdowns ticking. */
export function ProvidersAccounts({ store, ...view }: ViewProps & { store: AccountsStore }) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const hasCooldown = Object.values(snapshot.accounts.providers).some((pool) =>
    pool.accounts.some((account) => account.status === "cooldown"),
  );
  const nowMs = useNow(hasCooldown);
  const unavailable = view.unavailableReason !== null;

  useEffect(() => {
    if (!unavailable && !store.getSnapshot().hydrated) void store.load();
  }, [store, unavailable]);

  return (
    <ProvidersAccountsPanel
      {...view}
      accountsState={unavailable ? NO_ACCOUNTS : snapshot.accounts}
      onboardingSessions={snapshot.onboardingSessions}
      removingAccountIds={snapshot.removingAccountIds}
      loading={!unavailable && !snapshot.hydrated}
      error={unavailable ? null : snapshot.error}
      notice={unavailable ? null : snapshot.notice}
      nowMs={nowMs}
      onUpdatePolicy={store.updatePolicy}
      onReorder={store.reorder}
      onToggleEnabled={(provider, id, enabled) => store.updateAccount(provider, id, { enabled })}
      onRenameAlias={(provider, id, label) => store.updateAccount(provider, id, { label })}
      onRetryCooldown={store.retryCooldown}
      onStartReauth={store.startReauth}
      onRemoveAccount={store.remove}
      onStartOnboarding={(provider, mode, label) => store.startOnboarding({ provider, mode, label })}
      onSubmitOnboardingInput={store.submitOnboardingInput}
      onCancelOnboarding={store.cancelOnboarding}
      onDismissOnboarding={store.dismissSession}
      onDiscoverDefault={store.discoverDefault}
      onDismissMessage={store.dismissMessage}
    />
  );
}

function useNow(ticking: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return nowMs;
}
