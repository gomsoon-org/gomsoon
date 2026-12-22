import { useEffect, useState, useSyncExternalStore } from "react";
import type { AccountsStore } from "./accounts-store";
import { ProvidersAccountsPanel, type ProvidersAccountsPanelProps } from "./ProvidersAccountsPanel";

type ViewProps = Pick<
  ProvidersAccountsPanelProps,
  | "activeProvider"
  | "highlightedControlId"
  | "cliSettingsNode"
  | "cliSummaryBadge"
  | "cliOpen"
  | "onCliOpenChange"
  | "onSelectProvider"
>;

/** Connects the panel to the shared accounts store and keeps cooldown countdowns ticking. */
export function ProvidersAccounts({ store, ...view }: ViewProps & { store: AccountsStore }) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const hasCooldown = Object.values(snapshot.accounts.providers).some((pool) =>
    pool.accounts.some((account) => account.status === "cooldown"),
  );
  const nowMs = useNow(hasCooldown);

  useEffect(() => {
    if (!store.getSnapshot().hydrated) void store.load();
  }, [store]);

  return (
    <ProvidersAccountsPanel
      {...view}
      accountsState={snapshot.accounts}
      onboardingSessions={snapshot.onboardingSessions}
      removingAccountIds={snapshot.removingAccountIds}
      loading={!snapshot.hydrated}
      error={snapshot.error}
      notice={snapshot.notice}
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
