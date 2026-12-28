import { useState } from "react";
import { isBuiltinProvider, type ChatQuotaWaitState, type ProviderId } from "@gomsoon/protocol";
import { formatRemainingCooldown } from "../accounts/accounts-state";
import { formatMessageTimestamp } from "../lib/format-timestamp";
import { useNow } from "../lib/use-now";
import "../accounts/chat-accounts.css";

/** Resolves to an error message, or null when the account is ready again. */
export type RetryAccount = (
  provider: ProviderId,
  accountId: string,
) => Promise<string | null>;

/** Leaves out the countdown, which a screen reader would read out every second. */
export function announceQuotaWait(wait: ChatQuotaWaitState): string {
  const until = `Waiting for quota until ${formatMessageTimestamp(wait.resumeAt)}.`;
  return wait.targetAccountId ? `${until} ${wait.targetAccountLabel} resets first.` : until;
}

/** The daemon ends the wait, so the card stays until the session no longer has one. */
export function QuotaWaitCard({
  wait,
  onRetryAccount,
  onCancelTurn,
}: {
  wait: ChatQuotaWaitState;
  onRetryAccount: RetryAccount;
  onCancelTurn: () => Promise<void>;
}) {
  const nowMs = useNow(true);
  const [busy, setBusy] = useState<"retry" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { provider, targetAccountId } = wait;
  const retry = async (provider: ProviderId, accountId: string) => {
    setBusy("retry");
    setError(null);
    setError(await onRetryAccount(provider, accountId));
    setBusy(null);
  };
  const cancel = async () => {
    setBusy("cancel");
    setError(null);
    await onCancelTurn();
    setBusy(null);
  };

  return (
    <QuotaWaitCardView
      wait={wait}
      nowMs={nowMs}
      busy={busy}
      error={error}
      // Accounts stay on the Mac, so a paired device does not know which one to try.
      onRetry={targetAccountId && isBuiltinProvider(provider) ? () => void retry(provider, targetAccountId) : null}
      onCancel={() => void cancel()}
    />
  );
}

/** Defined once so that React calls it when the error appears, not on every countdown tick. */
const scrollCardIntoView = (errorElement: HTMLElement | null) => {
  errorElement?.closest(".ca-wait")?.scrollIntoView({ block: "nearest" });
};

export function QuotaWaitCardView({
  wait,
  nowMs,
  busy,
  error,
  onRetry,
  onCancel,
}: {
  wait: ChatQuotaWaitState;
  nowMs: number;
  busy: "retry" | "cancel" | null;
  error: string | null;
  onRetry: (() => void) | null;
  onCancel: () => void;
}) {
  const resumeTime = formatMessageTimestamp(wait.resumeAt);
  const isDue = Date.parse(wait.resumeAt) <= nowMs;

  return (
    <div className="ca-wait" role="group" aria-label="Quota wait">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
        <path d="M8 4.8V8l2.2 1.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
      <div className="ca-wait-text">
        <p className="ca-wait-title">
          Waiting for quota.{" "}
          {isDue ? (
            "Resuming…"
          ) : (
            <>
              Resumes in{" "}
              <span className="ca-wait-time">{formatRemainingCooldown(wait.resumeAt, nowMs)}</span>
            </>
          )}
        </p>
        <p>
          {wait.targetAccountId
            ? `${wait.targetAccountLabel} resets first, at ${resumeTime}.`
            : `The reply goes on at ${resumeTime}.`}{" "}
          A new message also ends the wait.
        </p>
        {error && (
          <p ref={scrollCardIntoView} className="ca-wait-error" role="alert">
            {`Could not retry: ${error}. Still waiting.`}
          </p>
        )}
      </div>
      <div className="ca-wait-actions">
        {onRetry && (
          <button type="button" className="ws-btn" disabled={busy !== null} onClick={onRetry}>
            {busy === "retry" ? "Retrying…" : "Retry now"}
          </button>
        )}
        <button type="button" className="ws-btn" disabled={busy !== null} onClick={onCancel}>
          {busy === "cancel" ? "Cancelling…" : "Cancel"}
        </button>
      </div>
    </div>
  );
}
