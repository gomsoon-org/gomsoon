import { useId, useSyncExternalStore, type CSSProperties } from "react";
import type { ChatSessionState, ProviderAccountsPool, ProviderId } from "@gomsoon/protocol";
import { PROVIDER_LABELS } from "../lib/provider-labels";
import { useNow } from "../lib/use-now";
import {
  ACCOUNT_BADGE_LABELS,
  deriveAccountBadge,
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
  isRemoteHost,
  onOpenSettings,
}: {
  store: AccountsStore;
  session: ChatSessionState;
  /** The store only ever holds this machine's accounts, so they are not shown for a paired Mac. */
  isRemoteHost: boolean;
  onOpenSettings: (provider: ProviderId) => void;
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const { provider } = session;
  const pool = provider === "antigravity" ? null : snapshot.accounts.providers[provider];
  const nowMs = useNow(
    Boolean(session.quotaWait) || Boolean(pool?.accounts.some((a) => a.status === "cooldown")),
  );
  // React IDs contain characters that a CSS anchor name cannot hold.
  const menuId = `account-status-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;

  // Antigravity has no managed accounts, and before the first snapshot there is nothing true to say.
  if (isRemoteHost || provider === "antigravity" || !pool || !snapshot.hydrated) {
    return <span className="ws-account-pill">{PROVIDER_LABELS[provider]}</span>;
  }
  return (
    <ChatAccountStatusView
      session={session}
      provider={provider}
      pool={pool}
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
  nowMs,
  menuId,
  onOpenSettings,
}: {
  session: ChatSessionState;
  provider: ProviderId;
  pool: ProviderAccountsPool;
  nowMs: number;
  menuId: string;
  onOpenSettings: (provider: ProviderId) => void;
}) {
  const header = describeHeaderAccount(session, pool, nowMs);
  const activeId = header.kind === "active" ? header.accountId : null;
  const providerLabel = PROVIDER_LABELS[provider];
  const anchorName = `--${menuId}`;
  const settingsLink = (text: string) => (
    <button type="button" className="ca-link" onClick={() => onOpenSettings(provider)}>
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
        {pool.accounts.length === 0 ? (
          <p className="ca-menu-note">
            No {providerLabel} accounts connected. {settingsLink("Add one in Settings")}
          </p>
        ) : (
          <>
            <p className="ca-menu-note">
              Using the default order
              {!pool.policy.autoFallbackEnabled &&
                ". Auto-fallback is off, so only the first enabled account runs."}
            </p>
            <ol className="ca-list">
              {pool.accounts.map((account, index) => {
                const badge = deriveAccountBadge(account, activeId, nowMs);
                const tone = BADGE_TONES[badge];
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
