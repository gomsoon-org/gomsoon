import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import {
  PROVIDER_IDS,
  resolveProviderAccountOrder,
  type AccountsState,
  type ProviderAccount,
  type ProviderId,
  type UsageAccount,
} from "@gomsoon/protocol";
import { useNow } from "../lib/use-now";
import { useUsage } from "../usage/Usage";
import { SortableDragHandle, SortableList } from "../sidebar/SortableList";
import {
  ACCOUNT_BADGE_LABELS,
  buildWeeklyWindowsMap,
  deriveAccountBadge,
  deriveActiveAccountId,
  formatAccountWeeklyResetLabel,
  formatRemainingCooldown,
} from "./accounts-state";
import type { AccountsStore } from "./accounts-store";
import "./accounts.css";

const PROVIDER_META: Record<ProviderId, { label: string; accent: string }> = {
  claude: { label: "Claude Code", accent: "#e59a4b" },
  codex: { label: "Codex / GPT", accent: "#58b795" },
  antigravity: { label: "Antigravity", accent: "#34d399" },
  gemini: { label: "Gemini CLI", accent: "#7ea8f8" },
};

export interface WorkspaceAccountOrderModalViewProps {
  workspaceKey: string;
  workspaceName: string;
  accountsState: AccountsState;
  usageAccounts?: readonly UsageAccount[];
  activeProvider: ProviderId;
  nowMs: number;
  error: string | null;
  onSelectProvider: (provider: ProviderId) => void;
  onReorder: (provider: ProviderId, orderedIds: string[]) => Promise<boolean>;
  onReset: (provider: ProviderId) => Promise<boolean>;
  onOpenDefaultSettings: (provider: ProviderId) => void;
  onClose: () => void;
}

export function WorkspaceAccountOrderModalView({
  workspaceKey,
  workspaceName,
  accountsState,
  usageAccounts,
  activeProvider,
  nowMs,
  error,
  onSelectProvider,
  onReorder,
  onReset,
  onOpenDefaultSettings,
  onClose,
}: WorkspaceAccountOrderModalViewProps) {
  const tabRefs = useRef<Partial<Record<ProviderId, HTMLButtonElement | null>>>({});
  const pool = accountsState.providers[activeProvider];
  const weeklyWindows = buildWeeklyWindowsMap(usageAccounts, activeProvider);
  const {
    accounts: ordered,
    isCustom,
    orderedByWeeklyReset,
    overridesWeeklyReset,
  } = resolveProviderAccountOrder(pool, workspaceKey, {
    weeklyWindowsByAccountId: weeklyWindows,
    nowMs,
  });
  const activeId = deriveActiveAccountId(ordered, nowMs, pool.policy.autoFallbackEnabled);

  const onTabKeyDown = (event: KeyboardEvent) => {
    const current = PROVIDER_IDS.indexOf(activeProvider);
    const last = PROVIDER_IDS.length - 1;
    const target = {
      ArrowRight: current === last ? 0 : current + 1,
      ArrowLeft: current === 0 ? last : current - 1,
      Home: 0,
      End: last,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const next = PROVIDER_IDS[target]!;
    onSelectProvider(next);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="wao-body">
      <header className="wao-head">
        <div className="wao-head-text">
          <span className="wao-kicker">Workspace account order</span>
          <h2 className="wao-title">{workspaceName}</h2>
        </div>
        <button type="button" className="gm-ghost-btn gm-small-btn" onClick={onClose}>
          Done
        </button>
      </header>

      <div className="pa-tabs" role="tablist" aria-label="Providers" onKeyDown={onTabKeyDown}>
        {PROVIDER_IDS.map((id) => {
          const hasCustom = Object.prototype.hasOwnProperty.call(
            accountsState.providers[id].workspaceOrders,
            workspaceKey,
          );
          const selected = id === activeProvider;
          return (
            <button
              key={id}
              ref={(node) => {
                tabRefs.current[id] = node;
              }}
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              className="pa-tab"
              onClick={() => onSelectProvider(id)}
            >
              <span
                className="gm-provider-dot"
                style={{ backgroundColor: PROVIDER_META[id].accent }}
                aria-hidden="true"
              />
              <span>{PROVIDER_META[id].label}</span>
              {hasCustom && <span className="wao-tab-custom">Custom</span>}
            </button>
          );
        })}
      </div>

      {error && (
        <div className="gm-banner error" role="alert">
          <span>{error}</span>
        </div>
      )}

      <div className={`wao-scope-note${isCustom ? " custom" : ""}`}>
        <div>
          <div className="wao-scope-title">
            <strong>
              {isCustom
                ? "Using this workspace's order"
                : orderedByWeeklyReset
                  ? "Ordering by earliest weekly reset"
                  : "Using the default order"}
            </strong>
            {overridesWeeklyReset && (
              <span className="wao-override-pill">Overrides earliest weekly reset</span>
            )}
          </div>
          <div className="gm-setting-desc">
            {isCustom
              ? overridesWeeklyReset
                ? `Fixed order for this workspace takes priority over ${PROVIDER_META[activeProvider].label}'s earliest-weekly-reset setting. Click "Use default order" to follow weekly resets again.`
                : "Changes only the order for this workspace. Accounts, sign-in, quota, and on/off stay shared."
              : orderedByWeeklyReset
                ? "Using the provider setting: accounts whose weekly quota resets soonest run first. Drag an account below to override with a fixed order for this workspace."
                : "Drag an account below to set a custom order for this workspace without changing the default."}
          </div>
        </div>
        {isCustom ? (
          <button
            type="button"
            className="gm-ghost-btn gm-small-btn"
            onClick={() => void onReset(activeProvider)}
          >
            Use default order
          </button>
        ) : (
          <button
            type="button"
            className="wao-inline-link"
            onClick={() => onOpenDefaultSettings(activeProvider)}
          >
            Open default settings
          </button>
        )}
      </div>

      {ordered.length === 0 ? (
        <div className="pa-empty">
          <div className="gm-setting-label">
            No {PROVIDER_META[activeProvider].label} accounts connected
          </div>
          <div className="gm-setting-desc">
            Add accounts in Settings to set a custom order for this workspace.
          </div>
          <button
            type="button"
            className="gm-primary-btn gm-small-btn"
            onClick={() => onOpenDefaultSettings(activeProvider)}
          >
            Open default settings
          </button>
        </div>
      ) : (
        <SortableList
          key={`${workspaceKey}-${activeProvider}`}
          items={ordered}
          getKey={(account) => account.id}
          getLabel={(account) => account.label}
          enabled={ordered.length > 1}
          onReorder={(ids) => void onReorder(activeProvider, ids)}
          className="pa-list"
          renderItem={(account: ProviderAccount, index: number) => {
            const badge = deriveAccountBadge(account, activeId, nowMs);
            const badgeText =
              badge === "cooldown" && account.cooldownUntil
                ? `${ACCOUNT_BADGE_LABELS.cooldown} · ${formatRemainingCooldown(account.cooldownUntil, nowMs)}`
                : ACCOUNT_BADGE_LABELS[badge];
            const weeklyResetLabel =
              orderedByWeeklyReset || overridesWeeklyReset
                ? formatAccountWeeklyResetLabel(weeklyWindows, account.id, nowMs)
                : null;
            return (
              <div className={`pa-row ${badge}`}>
                <div className="pa-row-main">
                  <SortableDragHandle ariaLabel={`Reorder ${account.label}`} className="pa-grip" />
                  <span className="pa-rank">#{index + 1}</span>
                  <div className="pa-row-info">
                    <div className="pa-row-title">
                      <span className="pa-row-name">{account.label}</span>
                      <span className={`pa-badge ${badge}`}>{badgeText}</span>
                    </div>
                    <div className="pa-row-sub">
                      <span>{account.kind === "default_cli" ? "Default CLI" : "Isolated"}</span>
                      {account.accountHint && <span className="gm-mono">{account.accountHint}</span>}
                      {weeklyResetLabel && (
                        <span
                          className={`pa-reset-chip${
                            orderedByWeeklyReset && account.id === activeId ? " primary" : ""
                          }`}
                        >
                          {weeklyResetLabel}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <span className="wao-shared-chip">
                  {account.enabled ? "Enabled (shared)" : "Disabled (shared)"}
                </span>
              </div>
            );
          }}
        />
      )}
    </div>
  );
}

/** Native modal dialog for editing a single workspace's per-vendor account order. */
export function WorkspaceAccountOrderModal({
  store,
  workspaceKey,
  workspaceName,
  initialProvider = "claude",
  onOpenDefaultSettings,
  onClose,
}: {
  store: AccountsStore;
  workspaceKey: string;
  workspaceName: string;
  initialProvider?: ProviderId;
  onOpenDefaultSettings: (provider: ProviderId) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [activeProvider, setActiveProvider] = useState<ProviderId>(initialProvider);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const hasCooldown = Object.values(snapshot.accounts.providers).some(
    (pool) =>
      pool.policy.prioritizeEarliestWeeklyReset ||
      pool.accounts.some((account) => account.status === "cooldown"),
  );
  const nowMs = useNow(hasCooldown);
  const usage = useUsage();

  useEffect(() => {
    setActiveProvider(initialProvider);
  }, [initialProvider, workspaceKey]);

  useEffect(() => {
    if (!store.getSnapshot().hydrated) void store.load();
  }, [store]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="wao-dialog"
      aria-label={`${workspaceName} account order`}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
    >
      <WorkspaceAccountOrderModalView
        workspaceKey={workspaceKey}
        workspaceName={workspaceName}
        accountsState={snapshot.accounts}
        usageAccounts={usage?.accounts}
        activeProvider={activeProvider}
        nowMs={nowMs}
        error={snapshot.error}
        onSelectProvider={setActiveProvider}
        onReorder={(provider, ids) => store.setWorkspaceOrder(provider, workspaceKey, ids)}
        onReset={(provider) => store.clearWorkspaceOrder(provider, workspaceKey)}
        onOpenDefaultSettings={(provider) => {
          onClose();
          onOpenDefaultSettings(provider);
        }}
        onClose={onClose}
      />
    </dialog>
  );
}
