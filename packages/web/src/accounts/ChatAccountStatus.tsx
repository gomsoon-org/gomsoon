import { useId, useSyncExternalStore, type CSSProperties } from "react";
import {
  isBuiltinProvider,
  resolveProviderAccountOrder,
  type ChatSessionState,
  type ProviderAccountsPool,
  type ProviderId,
  type UsageAccount,
} from "@gomsoon/protocol";
import { providerName } from "../lib/provider-labels";
import { heldChoices } from "../lib/provider-switch";
import { useNow } from "../lib/use-now";
import { useUsage } from "../usage/Usage";
import {
  ACCOUNT_BADGE_LABELS,
  buildWeeklyWindowsMap,
  deriveAccountBadge,
  formatAccountWeeklyResetLabel,
  formatRemainingCooldown,
  type AccountBadgeKind,
} from "./accounts-state";
import type { AccountsStore } from "./accounts-store";
import { describeHeaderAccount } from "./chat-account-view";
import "./chat-accounts.css";

type Tone = "ok" | "wait" | "bad" | "off";

const BADGE_TONES: Record<AccountBadgeKind, Tone> = {
  active: "ok",
  ready: "ok",
  cooldown: "wait",
  reauth_required: "bad",
  authenticating: "wait",
  disabled: "off",
};

const HEADER_TONES = { active: "ok", waiting: "wait", none: "off" } as const;

/** Read-only account status for the chat header. The order itself is edited in Settings. */
export function ChatAccountStatus({
  store,
  session,
  workspaceKey,
  isRemoteHost,
  onOpenSettings,
}: {
  store: AccountsStore;
  session: ChatSessionState;
  /** Canonical scope key for this workspace's account order (shared across git worktrees). */
  workspaceKey?: string | null;
  /** The store only ever holds this machine's accounts, so they are not shown for a paired Mac. */
  isRemoteHost: boolean;
  onOpenSettings: (provider: ProviderId, workspaceKey?: string | null) => void;
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const readHeld = () => heldChoices.get(session.sessionId);
  const held = useSyncExternalStore(heldChoices.subscribe, readHeld, readHeld);
  // An empty chat has nothing to move, so it is already the other provider's.
  const provider = (session.messages.length === 0 && held?.provider) || session.provider;
  const pool = isBuiltinProvider(provider) ? snapshot.accounts.providers[provider] : undefined;
  const nowMs = useNow(
    Boolean(session.quotaWait) ||
      Boolean(pool?.policy.prioritizeEarliestWeeklyReset) ||
      Boolean(pool?.accounts.some((a) => a.status === "cooldown")),
  );
  const usage = useUsage();
  // React IDs contain characters that a CSS anchor name cannot hold.
  const menuId = `account-status-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;

  // Only the local Mac has an account snapshot to display.
  if (isRemoteHost || !isBuiltinProvider(provider) || !pool || !snapshot.hydrated) {
    return <span className="ws-account-pill">{providerName(provider)}</span>;
  }
  return (
    <ChatAccountStatusView
      session={session}
      provider={provider}
      pool={pool}
      usageAccounts={usage?.accounts}
      workspaceKey={workspaceKey}
      nowMs={nowMs}
      menuId={menuId}
      onOpenSettings={onOpenSettings}
    />
  );
}

export function ChatAccountStatusView({
  session,
  provider,
  pool,
  usageAccounts,
  workspaceKey = null,
  nowMs,
  menuId,
  onOpenSettings,
}: {
  session: ChatSessionState;
  provider: ProviderId;
  pool: ProviderAccountsPool;
  usageAccounts?: readonly UsageAccount[];
  workspaceKey?: string | null;
  nowMs: number;
  menuId: string;
  onOpenSettings: (provider: ProviderId, workspaceKey?: string | null) => void;
}) {
  const weeklyWindows = buildWeeklyWindowsMap(usageAccounts, provider);
  const {
    accounts: orderedAccounts,
    isCustom,
    orderedByWeeklyReset,
    overridesWeeklyReset,
  } = resolveProviderAccountOrder(pool, workspaceKey, {
    weeklyWindowsByAccountId: weeklyWindows,
    nowMs,
  });
  const effectivePool: ProviderAccountsPool =
    isCustom || orderedByWeeklyReset ? { ...pool, accounts: orderedAccounts } : pool;
  const header = describeHeaderAccount(session, effectivePool, nowMs);
  const activeId = header.kind === "active" ? header.accountId : null;
  const providerLabel = providerName(provider);
  const anchorName = `--${menuId}`;
  const openActiveOrder = () => {
    if (isCustom && workspaceKey) {
      onOpenSettings(provider, workspaceKey);
    } else {
      onOpenSettings(provider);
    }
  };
  const settingsLink = (text: string) => (
    <button type="button" className="ca-link" onClick={openActiveOrder}>
      {text}
    </button>
  );

  return (
    <>
      <button
        type="button"
        className={`ca-pill ${HEADER_TONES[header.kind]}`}
        popoverTarget={menuId}
        style={{ anchorName } as CSSProperties}
      >
        <span className={`ca-dot ${HEADER_TONES[header.kind]}`} aria-hidden="true" />
        <span className="ca-pill-provider">{providerLabel}</span>{" "}
        <span className="ca-name" title={header.label}>
          {header.label}
        </span>{" "}
        {header.kind === "active" && <span className="sr-only">Active</span>}
        {header.kind === "waiting" && (
          <span className="ca-pill-time">
            {Date.parse(header.until) <= nowMs ? (
              "Resuming…"
            ) : (
              <>
                <span className="sr-only">Ready in </span>
                {formatRemainingCooldown(header.until, nowMs)}
              </>
            )}
          </span>
        )}
        <ChevronIcon />
      </button>

      <div
        id={menuId}
        popover="auto"
        role="group"
        aria-label={`${providerLabel} account status`}
        className="ca-menu"
        style={{ positionAnchor: anchorName } as CSSProperties}
      >
        {orderedAccounts.length === 0 ? (
          <p className="ca-menu-note">
            No {providerLabel} accounts connected.{" "}
            <button type="button" className="ca-link" onClick={() => onOpenSettings(provider)}>
              Add one in Settings
            </button>
          </p>
        ) : (
          <>
            <p className="ca-menu-note">
              {isCustom ? (
                <>
                  Using this workspace's order
                  {overridesWeeklyReset && (
                    <span className="ca-override-pill">Overrides weekly reset</span>
                  )}
                </>
              ) : orderedByWeeklyReset ? (
                "Ordering by earliest weekly reset"
              ) : (
                "Using the default order"
              )}
              {!pool.policy.autoFallbackEnabled &&
                ". Auto-fallback is off, so only the first enabled account runs."}
            </p>
            <ol className="ca-list">
              {orderedAccounts.map((account, index) => {
                const badge = deriveAccountBadge(account, activeId, nowMs);
                const tone = BADGE_TONES[badge];
                const resetChip =
                  orderedByWeeklyReset || overridesWeeklyReset
                    ? formatAccountWeeklyResetLabel(weeklyWindows, account.id, nowMs, true)
                    : null;
                return (
                  <li
                    key={account.id}
                    className={`ca-row${badge === "active" ? " active" : ""}${
                      badge === "disabled" || badge === "reauth_required" ? " blocked" : ""
                    }`}
                  >
                    <span className="ca-rank">{index + 1}</span>{" "}
                    <span className="ca-name" title={account.label}>
                      {account.label}
                    </span>{" "}
                    {resetChip && (
                      <span
                        className={`ca-reset-chip${
                          orderedByWeeklyReset && badge === "active" ? " primary" : ""
                        }`}
                      >
                        {resetChip}
                      </span>
                    )}
                    <span className={`ca-status ${tone}`}>
                      <span className={`ca-dot ${tone}`} aria-hidden="true" />
                      {badge === "cooldown" && account.cooldownUntil
                        ? `Ready in ${formatRemainingCooldown(account.cooldownUntil, nowMs)}`
                        : ACCOUNT_BADGE_LABELS[badge]}
                    </span>
                  </li>
                );
              })}
            </ol>
            <div className="ca-menu-foot">{settingsLink("Change order in Settings")}</div>
          </>
        )}
      </div>
    </>
  );
}

function ChevronIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
      <path
        d="M2 3.5 5 6.5 8 3.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
