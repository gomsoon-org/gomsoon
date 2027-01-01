import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  CHAT_PROVIDER_IDS,
  SUPPORTED_OAUTH_LOGIN_MODES,
  providerSupportsWeeklyReset,
  resolveProviderAccountOrder,
  type AccountOnboardingSession,
  type AccountsState,
  type OAuthLoginMode,
  type ProviderAccount,
  type ProviderAccountPolicy,
  type ProviderId,
  type UsageAccount,
} from "@gomsoon/protocol";
import { ToggleSwitch } from "../settings/ToggleSwitch";
import { PlusIcon, RefreshIcon } from "../settings/icons";
import { SortableDragHandle, SortableList } from "../sidebar/SortableList";
import {
  ACCOUNT_BADGE_LABELS,
  buildWeeklyWindowsMap,
  deriveAccountBadge,
  deriveActiveAccountId,
  formatAccountWeeklyResetLabel,
  formatRemainingCooldown,
  getFailedOnboardingSession,
  isAccountUsable,
  listActiveOnboardingSessions,
  type AccountBadgeKind,
} from "./accounts-state";
import "./accounts.css";

const PROVIDER_TABS: Record<
  ProviderId,
  { label: string; shortLabel: string; accent: string; defaultPath: string }
> = {
  claude: {
    label: "Claude Code",
    shortLabel: "Claude",
    accent: "#e59a4b",
    defaultPath: "~/.claude",
  },
  codex: {
    label: "Codex / GPT",
    shortLabel: "Codex",
    accent: "#58b795",
    defaultPath: "~/.codex",
  },
  gemini: {
    label: "Gemini CLI",
    shortLabel: "Gemini",
    accent: "#7ea8f8",
    defaultPath: "~/.gemini",
  },
  antigravity: {
    label: "Antigravity",
    shortLabel: "Antigravity",
    accent: "#34d399",
    defaultPath: "~/.gemini/antigravity-cli",
  },
};

const LOGIN_MODE_LABELS: Record<OAuthLoginMode, string> = {
  browser: "Browser sign-in",
  device_auth: "Device code",
  manual_code: "Paste code",
};

/** Resolves to whether the daemon accepted the action. */
type Result = Promise<boolean>;

type AgentTab = { selected: boolean; content: ReactNode; onSelect: () => void };
type TabId = ProviderId | "custom" | "catalog";

export interface ProvidersAccountsPanelProps {
  accountsState: AccountsState;
  usageAccounts?: readonly UsageAccount[];
  onboardingSessions: readonly AccountOnboardingSession[];
  removingAccountIds: ReadonlySet<string>;
  activeProvider: ProviderId;
  /** Set when the accounts cannot be managed from here, such as while viewing a paired Mac. */
  unavailableReason: string | null;
  loading: boolean;
  error: string | null;
  notice: string | null;
  nowMs: number;
  highlightedControlId: string | null;
  /** The provider's CLI settings, shown in a disclosure under the account list. */
  cliSettingsNode: ReactNode;
  cliSummaryBadge: ReactNode;
  cliOpen: boolean;
  onCliOpenChange: (open: boolean) => void;
  onSelectProvider: (provider: ProviderId) => void;
  /** The tab for the user's own agents. Never shown away from this Mac. */
  custom?: AgentTab;
  catalog?: AgentTab;
  onUpdatePolicy: (provider: ProviderId, patch: Partial<ProviderAccountPolicy>) => Result;
  onReorder: (provider: ProviderId, orderedIds: string[]) => Result;
  onToggleEnabled: (provider: ProviderId, accountId: string, enabled: boolean) => Result;
  onRenameAlias: (provider: ProviderId, accountId: string, label: string) => Result;
  onRetryCooldown: (provider: ProviderId, accountId: string) => Result;
  onStartReauth: (provider: ProviderId, accountId: string) => Result;
  onRemoveAccount: (provider: ProviderId, accountId: string) => Result;
  onStartOnboarding: (provider: ProviderId, mode: OAuthLoginMode, label?: string) => Result;
  onSubmitOnboardingInput: (sessionId: string, input: string) => Result;
  onCancelOnboarding: (sessionId: string) => Result;
  onDismissOnboarding: (sessionId: string) => void;
  onDiscoverDefault: (provider: ProviderId) => Result;
  onDismissMessage: () => void;
}

function CliDisclosure(props: ProvidersAccountsPanelProps) {
  return (
    <details
      className="pa-cli"
      open={props.cliOpen}
      onToggle={(event) => props.onCliOpenChange(event.currentTarget.open)}
    >
      <summary>
        <span>CLI binary, models &amp; environment</span>
        {props.cliSummaryBadge}
      </summary>
      <div className="pa-cli-body">{props.cliSettingsNode}</div>
    </details>
  );
}

export function ProvidersAccountsPanel(props: ProvidersAccountsPanelProps) {
  const { accountsState, activeProvider, highlightedControlId, nowMs } = props;
  const tab = PROVIDER_TABS[activeProvider];
  const pool = accountsState.providers[activeProvider];
  const { accounts, policy } = pool;
  const highlight = (controlId: string) =>
    highlightedControlId === controlId ? " highlighted" : "";

  const supportsWeeklyReset = providerSupportsWeeklyReset(activeProvider);
  const weeklyWindows = buildWeeklyWindowsMap(props.usageAccounts, activeProvider);
  const resolvedOrder = resolveProviderAccountOrder(pool, null, {
    weeklyWindowsByAccountId: weeklyWindows,
    nowMs,
  });
  const activeId = deriveActiveAccountId(
    resolvedOrder.accounts,
    nowMs,
    policy.autoFallbackEnabled,
  );
  const activeIndex = accounts.findIndex((account) => account.id === activeId);
  const activeWeeklyResetLabel =
    resolvedOrder.orderedByWeeklyReset && activeId
      ? formatAccountWeeklyResetLabel(weeklyWindows, activeId, nowMs)
      : null;
  const activeSessions = listActiveOnboardingSessions(props.onboardingSessions, activeProvider);
  const failedSession = getFailedOnboardingSession(props.onboardingSessions, activeProvider);
  const hasDefaultAccount = accounts.some((account) => account.kind === "default_cli");

  // Remembers which provider the form was opened for, so switching tabs closes it.
  const [addingFor, setAddingFor] = useState<ProviderId | null>(null);
  const [scanning, setScanning] = useState(false);

  const scanDefault = async () => {
    setScanning(true);
    await props.onDiscoverDefault(activeProvider);
    setScanning(false);
  };

  const accountActions = (
    <div className="pa-actions">
      {!hasDefaultAccount && (
        <button
          type="button"
          className="gm-ghost-btn"
          disabled={scanning}
          onClick={() => void scanDefault()}
        >
          <RefreshIcon size={13} />
          <span>{scanning ? "Scanning…" : "Scan default CLI"}</span>
        </button>
      )}
      <button
        type="button"
        className="gm-primary-btn pa-add-btn"
        aria-expanded={addingFor === activeProvider}
        onClick={() => setAddingFor((open) => (open === activeProvider ? null : activeProvider))}
      >
        <PlusIcon size={13} />
        <span>Add {tab.shortLabel} account</span>
      </button>
    </div>
  );

  if (props.catalog?.selected && props.unavailableReason !== null) {
    return (
      <>
        {props.catalog.content}
        <button type="button" className="gm-ghost-btn" onClick={() => props.onSelectProvider(activeProvider)}>
          Provider settings
        </button>
      </>
    );
  }

  const extraTab = props.catalog?.selected ? "catalog"
    : props.custom?.selected && props.unavailableReason === null ? "custom" : null;
  if (extraTab) {
    return (
      <div>
        <ProviderTabs {...props} />
        <div role="tabpanel" id="pa-tabpanel" aria-labelledby={`pa-tab-${extraTab}`}>
          {props[extraTab]?.content}
        </div>
      </div>
    );
  }

  return (
    <div>
      <ProviderTabs {...props} />

      <div role="tabpanel" id="pa-tabpanel" aria-labelledby={`pa-tab-${activeProvider}`}>
        {props.error && (
          <div className="gm-banner error" role="alert">
            <span>{props.error}</span>
            <button
              type="button"
              className="gm-ghost-btn gm-small-btn"
              onClick={props.onDismissMessage}
            >
              Dismiss
            </button>
          </div>
        )}
        {props.notice && (
          <div className="gm-banner info" role="status">
            <span>{props.notice}</span>
            <button
              type="button"
              className="gm-ghost-btn gm-small-btn"
              onClick={props.onDismissMessage}
            >
              Dismiss
            </button>
          </div>
        )}

        {props.unavailableReason !== null ? (
          <div className="gm-empty-well" role="note">
            {props.unavailableReason}
          </div>
        ) : props.loading ? (
          !props.error && (
            <div className="gm-setting-stack" aria-busy="true" aria-label="Loading accounts">
              <div className="gm-skeleton-row" />
              <div className="gm-skeleton-row" />
            </div>
          )
        ) : (
          <>
            {accounts.length > 0 && (
              <div className="pa-summary">
                <div className="pa-summary-next">
                  <span className="pa-summary-label">Next to run</span>
                  <strong>
                    {activeIndex >= 0
                      ? `#${activeIndex + 1} ${accounts[activeIndex]!.label}`
                      : "No account available"}
                  </strong>
                  {activeWeeklyResetLabel && (
                    <span className="pa-reset-chip primary">{activeWeeklyResetLabel}</span>
                  )}
                  {activeIndex < 0 &&
                    !policy.autoFallbackEnabled &&
                    accounts.some((account) => isAccountUsable(account, nowMs)) && (
                      <span className="gm-setting-desc">
                        Auto-fallback is off, so only the top enabled account can run.
                      </span>
                    )}
                </div>
                {accountActions}
              </div>
            )}

            <div className="pa-policies">
              <PolicyCard
                controlId="ctrl-providers-auto-fallback"
                className={highlight("ctrl-providers-auto-fallback")}
                label="Auto-fallback on quota limit"
                description="Switch mid-turn to the next ready account when quota runs out or sign-in expires."
                checked={policy.autoFallbackEnabled}
                onChange={(next) =>
                  void props.onUpdatePolicy(activeProvider, { autoFallbackEnabled: next })
                }
              />
              <PolicyCard
                controlId="ctrl-providers-wait-resume"
                className={highlight("ctrl-providers-wait-resume")}
                label="Wait & auto-resume when all exhausted"
                description="Pause the turn until the earliest quota reset, then continue instead of failing."
                checked={policy.waitOnAllExhaustedEnabled}
                onChange={(next) =>
                  void props.onUpdatePolicy(activeProvider, { waitOnAllExhaustedEnabled: next })
                }
              />
              {supportsWeeklyReset && (
                <PolicyCard
                  controlId="ctrl-providers-earliest-weekly-reset"
                  className={highlight("ctrl-providers-earliest-weekly-reset")}
                  label="Prioritize earliest weekly reset"
                  description="Start with the account whose weekly quota resets soonest. Manual order stays the tie-breaker."
                  checked={policy.prioritizeEarliestWeeklyReset}
                  onChange={(next) =>
                    void props.onUpdatePolicy(activeProvider, {
                      prioritizeEarliestWeeklyReset: next,
                    })
                  }
                />
              )}
            </div>

            {failedSession && (
              <div className="gm-banner error" role="alert">
                <span>
                  Sign-in for {failedSession.label}{" "}
                  {failedSession.status === "timed_out" ? "timed out" : "failed"}
                  {failedSession.error ? `: ${failedSession.error}` : "."}
                </span>
                <button
                  type="button"
                  className="gm-ghost-btn gm-small-btn"
                  onClick={() => props.onDismissOnboarding(failedSession.sessionId)}
                >
                  Dismiss
                </button>
              </div>
            )}

            {addingFor === activeProvider && (
              <AddAccountForm
                provider={activeProvider}
                onStart={props.onStartOnboarding}
                onClose={() =>
                  // A slow start may finish after the user opened another provider's form.
                  setAddingFor((open) => (open === activeProvider ? null : open))
                }
              />
            )}

            {activeSessions.map((session) => (
              <OnboardingCard
                key={session.sessionId}
                session={session}
                onSubmitInput={props.onSubmitOnboardingInput}
                onCancel={props.onCancelOnboarding}
              />
            ))}

            <div
              className={`pa-queue${highlight("ctrl-providers-account-priority")}`}
              data-control-id="ctrl-providers-account-priority"
              tabIndex={-1}
            >
              {accounts.length === 0 ? (
                <div className="pa-empty">
                  <div className="gm-setting-label">No {tab.label} accounts connected yet</div>
                  <div className="gm-setting-desc">
                    Link the login already in <code className="gm-mono">{tab.defaultPath}</code>, or
                    add a separate subscription account.
                  </div>
                  {accountActions}
                </div>
              ) : (
                <SortableList
                  key={activeProvider}
                  items={accounts}
                  getKey={accountKey}
                  getLabel={accountLabel}
                  enabled={accounts.length > 1}
                  onReorder={(ids) => void props.onReorder(activeProvider, ids)}
                  className="pa-list"
                  renderItem={(account, index) => {
                    const weeklyResetLabel = resolvedOrder.orderedByWeeklyReset
                      ? formatAccountWeeklyResetLabel(weeklyWindows, account.id, nowMs)
                      : null;
                    return (
                      <AccountRow
                        account={account}
                        rank={index + 1}
                        badge={deriveAccountBadge(account, activeId, nowMs)}
                        weeklyResetLabel={weeklyResetLabel}
                        weeklyResetPrimary={account.id === activeId}
                        nowMs={nowMs}
                        removing={props.removingAccountIds.has(account.id)}
                        onToggleEnabled={props.onToggleEnabled}
                        onRenameAlias={props.onRenameAlias}
                        onRetryCooldown={props.onRetryCooldown}
                        onStartReauth={props.onStartReauth}
                        onRemoveAccount={props.onRemoveAccount}
                      />
                    );
                  }}
                />
              )}
              {resolvedOrder.orderedByWeeklyReset && accounts.length > 1 && (
                <p className="pa-tiebreaker-hint">
                  Drag accounts to set the manual tie-breaker order (used when weekly resets match
                  or are unknown).
                </p>
              )}
            </div>
          </>
        )}

        <CliDisclosure {...props} />
      </div>
    </div>
  );
}

function accountLabel(account: ProviderAccount): string {
  return account.label;
}

function accountKey(account: ProviderAccount): string {
  return account.id;
}

function ProviderTabs({
  accountsState,
  activeProvider,
  highlightedControlId,
  loading,
  unavailableReason,
  nowMs,
  onSelectProvider,
  custom,
  catalog,
}: ProvidersAccountsPanelProps) {
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});
  const own = unavailableReason === null ? custom : undefined;
  const ids: TabId[] = [...CHAT_PROVIDER_IDS];
  if (own) ids.push("custom");
  if (catalog) ids.push("catalog");
  const selectedId = catalog?.selected ? "catalog" : own?.selected ? "custom" : activeProvider;

  const select = (id: TabId) => {
    if (id === "custom") own?.onSelect();
    else if (id === "catalog") catalog?.onSelect();
    else onSelectProvider(id);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const current = ids.indexOf(selectedId);
    const last = ids.length - 1;
    const target = {
      ArrowRight: current === last ? 0 : current + 1,
      ArrowLeft: current === 0 ? last : current - 1,
      Home: 0,
      End: last,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const next = ids[target]!;
    select(next);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="pa-tabs" role="tablist" aria-label="Providers" onKeyDown={onKeyDown}>
      {CHAT_PROVIDER_IDS.map((id) => {
        const accounts = accountsState.providers[id].accounts;
        const usable = accounts.filter((account) => isAccountUsable(account, nowMs)).length;
        const controlId = `ctrl-providers-tab-${id}`;
        const selected = id === selectedId;
        return (
          <button
            key={id}
            ref={(node) => {
              tabRefs.current[id] = node;
            }}
            type="button"
            role="tab"
            id={`pa-tab-${id}`}
            aria-selected={selected}
            aria-controls="pa-tabpanel"
            tabIndex={selected ? 0 : -1}
            data-control-id={controlId}
            className={`pa-tab${highlightedControlId === controlId ? " highlighted" : ""}`}
            onClick={() => onSelectProvider(id)}
          >
            <span
              className="gm-provider-dot"
              style={{ backgroundColor: PROVIDER_TABS[id].accent }}
              aria-hidden="true"
            />
            <span>{PROVIDER_TABS[id].label}</span>
            {!loading && unavailableReason === null && (
              <span
                className="pa-tab-count"
                aria-label={`${usable} of ${accounts.length} accounts ready`}
              >
                {usable}/{accounts.length}
              </span>
            )}
          </button>
        );
      })}
      {(["custom", "catalog"] as const).map((id) => {
        const tab = id === "custom" ? own : catalog;
        if (!tab) return null;
        return (
          <button
            key={id}
            ref={(node) => { tabRefs.current[id] = node; }}
            type="button"
            role="tab"
            id={`pa-tab-${id}`}
            aria-selected={selectedId === id}
            aria-controls="pa-tabpanel"
            tabIndex={selectedId === id ? 0 : -1}
            className="pa-tab"
            onClick={tab.onSelect}
          >
            <span>{id === "custom" ? "Custom" : "Catalog"}</span>
          </button>
        );
      })}
    </div>
  );
}

function PolicyCard({
  controlId,
  className,
  label,
  description,
  checked,
  onChange,
}: {
  controlId: string;
  className: string;
  label: string;
  description: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div
      className={`gm-setting-row pa-policy${className}`}
      data-control-id={controlId}
      tabIndex={-1}
    >
      <div>
        <div className="gm-setting-label">{label}</div>
        <div className="gm-setting-desc">{description}</div>
      </div>
      <ToggleSwitch checked={checked} label={label} onChange={onChange} />
    </div>
  );
}

function AddAccountForm({
  provider,
  onStart,
  onClose,
}: {
  provider: ProviderId;
  onStart: ProvidersAccountsPanelProps["onStartOnboarding"];
  onClose: () => void;
}) {
  const modes = SUPPORTED_OAUTH_LOGIN_MODES[provider];
  const [mode, setMode] = useState<OAuthLoginMode>(modes[0]!);
  const [label, setLabel] = useState("");
  const [starting, setStarting] = useState(false);

  return (
    <form
      className="pa-auth-card"
      aria-label={`Add ${PROVIDER_TABS[provider].label} account`}
      onSubmit={async (event) => {
        event.preventDefault();
        setStarting(true);
        const started = await onStart(provider, mode, label.trim() || undefined);
        setStarting(false);
        if (started) onClose();
      }}
    >
      <div className="pa-auth-head">
        <span className="pa-auth-title">Add {PROVIDER_TABS[provider].label} account</span>
        <button type="button" className="gm-ghost-btn gm-small-btn" onClick={onClose}>
          Close
        </button>
      </div>
      {provider === "antigravity" ? (
        <p className="gm-setting-desc">Sign in with a personal Google Account, then paste the code here.</p>
      ) : (
        <fieldset className="pa-modes">
          <legend className="gm-sr-only">Sign-in method</legend>
          {modes.map((option) => (
            <label key={option} className="pa-mode">
              <input
                type="radio"
                name="pa-login-mode"
                checked={mode === option}
                onChange={() => setMode(option)}
              />
              <span>{LOGIN_MODE_LABELS[option]}</span>
            </label>
          ))}
        </fieldset>
      )}
      <div className="pa-inline-form">
        <input
          type="text"
          className="gm-input"
          aria-label="Account name"
          placeholder={provider === "antigravity" ? "Name (optional), e.g. Backup" : `Name (optional), e.g. ${PROVIDER_TABS[provider].shortLabel} Work`}
          maxLength={100}
          value={label}
          autoFocus
          onChange={(event) => setLabel(event.target.value)}
        />
        <button type="submit" className="gm-primary-btn pa-add-btn" disabled={starting}>
          {starting ? "Starting…" : "Start sign-in"}
        </button>
      </div>
    </form>
  );
}

function OnboardingCard({
  session,
  onSubmitInput,
  onCancel,
}: {
  session: AccountOnboardingSession;
  onSubmitInput: ProvidersAccountsPanelProps["onSubmitOnboardingInput"];
  onCancel: ProvidersAccountsPanelProps["onCancelOnboarding"];
}) {
  const [code, setCode] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);

  const status = submitted
    ? "Code sent. If sign-in does not finish, paste a new code."
    : session.status === "verifying"
      ? "Checking your sign-in…"
      : session.deviceCode
        ? "Open the link and enter this code:"
        : session.authUrl && session.mode === "manual_code"
          ? session.provider === "antigravity"
            ? "Sign in with your personal Google Account and paste the code below."
            : "Open this link, sign in, then paste the code below:"
          : session.authUrl
            ? "Finish signing in with the browser window that opened, or use this link:"
            : "Waiting for the CLI to start sign-in…";

  return (
    <section className="pa-auth-card" aria-label={`Sign-in for ${session.label}`}>
      <div className="pa-auth-head">
        <span className="pa-auth-title">
          {session.isReauth ? "Signing in again to" : "Adding"} {session.label}
        </span>
        <button
          type="button"
          className="gm-ghost-btn gm-small-btn"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await onCancel(session.sessionId);
            setBusy(false);
          }}
        >
          Cancel
        </button>
      </div>

      <div className="gm-setting-desc" role="status">
        {status}
      </div>

      {session.deviceCode && (
        <div className="pa-auth-line">
          <span className="pa-device-code gm-mono">{session.deviceCode}</span>
          <CopyButton text={session.deviceCode} label="Copy code" />
        </div>
      )}
      {session.authUrl && (
        <div className="pa-auth-line">
          <a
            href={session.authUrl}
            target="_blank"
            rel="noreferrer"
            className="pa-auth-link gm-mono"
          >
            {session.provider === "antigravity" ? "Sign in with Google" : session.authUrl}
          </a>
          <CopyButton text={session.authUrl} label="Copy link" />
        </div>
      )}

      {session.awaitingCodeInput && (
        <form
          className="pa-inline-form"
          onSubmit={async (event) => {
            event.preventDefault();
            setBusy(true);
            const accepted = await onSubmitInput(session.sessionId, code.trim());
            setBusy(false);
            if (accepted) {
              setCode("");
              setSubmitted(true);
            }
          }}
        >
          <input
            type="text"
            className="gm-input gm-mono"
            aria-label="Authorization code"
            placeholder="Paste the code shown after sign-in"
            autoComplete="off"
            spellCheck={false}
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
              setSubmitted(false);
            }}
          />
          <button
            type="submit"
            className="gm-primary-btn pa-add-btn"
            disabled={busy || !code.trim()}
          >
            Submit
          </button>
        </form>
      )}

      {session.signInCommand && (
        <details className="pa-fallback">
          <summary>Trouble signing in?</summary>
          <div className="gm-setting-desc">Run this in a terminal on the daemon machine:</div>
          <div className="pa-auth-line">
            <code className="pa-command gm-mono">{session.signInCommand}</code>
            <CopyButton text={session.signInCommand} label="Copy command" />
          </div>
        </details>
      )}
    </section>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <button
      type="button"
      className="gm-ghost-btn gm-small-btn"
      onClick={() => {
        // Unavailable outside secure contexts; the text stays selectable there.
        navigator.clipboard?.writeText(text).then(
          () => setCopied(true),
          () => undefined,
        );
      }}
    >
      {copied ? "Copied" : label}
    </button>
  );
}

function AccountRow({
  account,
  rank,
  badge,
  weeklyResetLabel,
  weeklyResetPrimary,
  nowMs,
  removing,
  onToggleEnabled,
  onRenameAlias,
  onRetryCooldown,
  onStartReauth,
  onRemoveAccount,
}: {
  account: ProviderAccount;
  rank: number;
  badge: AccountBadgeKind;
  weeklyResetLabel?: string | null;
  weeklyResetPrimary?: boolean;
  nowMs: number;
  removing: boolean;
} & Pick<
  ProvidersAccountsPanelProps,
  | "onToggleEnabled"
  | "onRenameAlias"
  | "onRetryCooldown"
  | "onStartReauth"
  | "onRemoveAccount"
>) {
  const { id, provider, label } = account;
  const isDefault = account.kind === "default_cli";
  const [draft, setDraft] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const renameRef = useRef<HTMLButtonElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  const editing = draft !== null;

  const stopEditing = () => {
    setDraft(null);
    requestAnimationFrame(() => renameRef.current?.focus());
  };

  const stopConfirming = () => {
    setConfirming(false);
    removeRef.current?.focus();
  };

  const badgeText =
    badge === "cooldown" && account.cooldownUntil
      ? `${ACCOUNT_BADGE_LABELS.cooldown} · ${formatRemainingCooldown(account.cooldownUntil, nowMs)}`
      : ACCOUNT_BADGE_LABELS[badge];

  return (
    <div className={`pa-row ${badge}`} aria-busy={removing}>
      <div className="pa-row-main">
        <SortableDragHandle ariaLabel={`Reorder ${label}`} className="pa-grip" />
        <span className="pa-rank">#{rank}</span>
        <div className="pa-row-info">
          {editing ? (
            <form
              className="pa-inline-form"
              onSubmit={(event) => {
                event.preventDefault();
                const next = draft.trim();
                if (next && next !== label) void onRenameAlias(provider, id, next);
                stopEditing();
              }}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                stopEditing();
              }}
            >
              <input
                type="text"
                className="gm-input"
                aria-label={`New name for ${label}`}
                maxLength={100}
                value={draft}
                autoFocus
                onChange={(event) => setDraft(event.target.value)}
              />
              <button type="submit" className="gm-primary-btn gm-small-btn" disabled={!draft.trim()}>
                Save
              </button>
              <button type="button" className="gm-ghost-btn gm-small-btn" onClick={stopEditing}>
                Cancel
              </button>
            </form>
          ) : (
            <div className="pa-row-title">
              <span className="pa-row-name">{label}</span>
              <span className={`pa-badge ${badge}`}>{badgeText}</span>
            </div>
          )}
          <div className="pa-row-sub">
            <span>{isDefault ? "Default CLI" : "Isolated"}</span>
            {account.accountHint && <span className="gm-mono">{account.accountHint}</span>}
            {weeklyResetLabel && (
              <span className={`pa-reset-chip${weeklyResetPrimary ? " primary" : ""}`}>
                {weeklyResetLabel}
              </span>
            )}
            {account.lastError && <span className="pa-row-error">{account.lastError}</span>}
          </div>
        </div>
      </div>

      <div className="pa-row-controls">
        {badge === "cooldown" && (
          <button
            type="button"
            className="gm-ghost-btn gm-small-btn"
            aria-label={`Retry ${label} now`}
            onClick={() => {
              // This button disappears on success, so keep keyboard focus in the row.
              renameRef.current?.focus();
              void onRetryCooldown(provider, id);
            }}
          >
            Retry
          </button>
        )}
        {badge === "reauth_required" && (
          <button
            type="button"
            className="gm-primary-btn gm-small-btn"
            aria-label={`Re-auth ${label}`}
            onClick={() => {
              renameRef.current?.focus();
              void onStartReauth(provider, id);
            }}
          >
            Re-auth
          </button>
        )}
        {!editing && (
          <button
            ref={renameRef}
            type="button"
            className="gm-ghost-btn gm-small-btn"
            aria-label={`Rename ${label}`}
            disabled={removing}
            onClick={() => setDraft(label)}
          >
            Rename
          </button>
        )}
        <button
          ref={removeRef}
          type="button"
          className="gm-ghost-btn gm-small-btn"
          aria-label={`Remove ${label}`}
          aria-expanded={confirming}
          disabled={removing}
          onClick={() => setConfirming((open) => !open)}
        >
          {removing ? "Removing…" : "Remove"}
        </button>
        <ToggleSwitch
          checked={account.enabled}
          disabled={removing}
          label={`Enable ${label}`}
          onChange={(next) => void onToggleEnabled(provider, id, next)}
        />
      </div>

      {confirming && !removing && (
        <div
          className="pa-confirm"
          role="group"
          aria-labelledby={`pa-confirm-${id}`}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            stopConfirming();
          }}
        >
          <span id={`pa-confirm-${id}`}>
            {isDefault
              ? `Unlink ${label} from Gomsoon? Your ${PROVIDER_TABS[provider].defaultPath} login stays as it is.`
              : `Sign out of ${label} and delete its saved login?`}
          </span>
          <div className="pa-actions">
            <button
              type="button"
              className="gm-ghost-btn gm-small-btn"
              autoFocus
              onClick={stopConfirming}
            >
              Cancel
            </button>
            <button
              type="button"
              className="gm-danger-btn gm-small-btn"
              onClick={(event) => {
                event.currentTarget.closest<HTMLElement>(".pa-queue")?.focus();
                setConfirming(false);
                void onRemoveAccount(provider, id);
              }}
            >
              {isDefault ? "Unlink" : "Sign out & remove"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
