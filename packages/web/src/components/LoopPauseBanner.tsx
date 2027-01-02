import { useState } from "react";
import type { LoopPauseState } from "@gomsoon/protocol";

export interface LoopPauseBannerProps {
  pause: LoopPauseState;
  onResume: () => Promise<void>;
  onDismiss: () => Promise<void>;
}

export function LoopPauseBanner({ pause, onResume, onDismiss }: LoopPauseBannerProps) {
  const [busyAction, setBusyAction] = useState<"resume" | "dismiss" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const primaryTarget = pause.command || pause.summary || "";
  const detailText =
    primaryTarget && pause.errorSnippet
      ? `${primaryTarget} → ${pause.errorSnippet}`
      : primaryTarget || pause.errorSnippet || "";

  const runAction = async (kind: "resume" | "dismiss", fn: () => Promise<void>) => {
    setBusyAction(kind);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusyAction(null);
    }
  };

  return (
    <div className="ws-loop-pause-wrap">
      <div className="ws-loop-pause-bar" role="region" aria-label="Loop guard paused">
        <div className="ws-loop-pause-main">
          <div className="ws-loop-pause-head">
            <span className="ws-loop-pause-pill">LOOP GUARD PAUSED</span>
            <strong className="ws-loop-pause-title">
              {pause.toolName} failed {pause.consecutiveFailures} times with the same error
            </strong>
          </div>
          {detailText && (
            <div className="ws-loop-pause-detail gm-mono" title={detailText}>
              {detailText}
            </div>
          )}
          {error && (
            <div className="ws-loop-pause-error" role="alert">
              {error}
            </div>
          )}
        </div>
        <div className="ws-loop-pause-actions">
          <button
            type="button"
            className="ws-loop-resume-btn"
            disabled={busyAction !== null}
            onClick={() => void runAction("resume", onResume)}
          >
            {busyAction === "resume" ? "Resuming…" : "Resume"}
          </button>
          <button
            type="button"
            className="ws-loop-dismiss-btn"
            disabled={busyAction !== null}
            onClick={() => void runAction("dismiss", onDismiss)}
          >
            {busyAction === "dismiss" ? "Dismissing…" : "Dismiss"}
          </button>
        </div>
      </div>
    </div>
  );
}
