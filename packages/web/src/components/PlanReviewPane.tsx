import { useEffect, useState } from "react";
import type { ChatPlanEntry, SessionGoalState } from "@gomsoon/protocol";
import { useBackHandler } from "../lib/back-stack";
import { MarkdownContent } from "./MarkdownContent";
import { REVIEW_STATUS_LABELS } from "./SessionGoalBar";
import "./session-goal.css";

const STEP_ICON: Record<ChatPlanEntry["status"], string> = {
  completed: "✓",
  in_progress: "●",
  pending: "○",
  failed: "!",
  skipped: "–",
};

export interface PlanReviewPaneProps {
  sessionGoal: SessionGoalState;
  phone: boolean;
  hideHeader?: boolean;
  busy?: boolean;
  disabled?: boolean;
  onApprove: (note: string) => Promise<void>;
  onRequestChanges: (note: string) => Promise<void>;
  onClear: () => Promise<void>;
  onClose: () => void;
}

export function PlanReviewPane({
  sessionGoal,
  phone,
  hideHeader = false,
  busy = false,
  disabled = false,
  onApprove,
  onRequestChanges,
  onClear,
  onClose,
}: PlanReviewPaneProps) {
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState<"approve" | "revise" | "clear" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useBackHandler(phone, onClose);

  useEffect(() => {
    if (!phone) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phone, onClose]);

  const completedCount = sessionGoal.steps.filter((s) => s.status === "completed").length;
  const totalCount = sessionGoal.steps.length;
  const progressPct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

  const runAction = async (kind: "approve" | "revise" | "clear") => {
    if (submitting || disabled) return;
    setSubmitting(kind);
    setError(null);
    const trimmed = note.trim();
    try {
      if (kind === "approve") {
        await onApprove(trimmed);
        setNote("");
        if (phone) onClose();
      } else if (kind === "revise") {
        await onRequestChanges(trimmed);
        setNote("");
        if (phone) onClose();
      } else {
        await onClear();
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(null);
    }
  };

  const content = (
    <aside
      className={`plan-pane${phone ? " plan-pane-phone" : ""}`}
      aria-label="Plan Review"
    >
      {phone && <div className="plan-sheet-handle" aria-hidden="true" />}
      {(!hideHeader || phone) && (
        <header className="plan-pane-head">
          <div className="plan-pane-title-row">
            <h2 className="plan-pane-title">Plan Review</h2>
            <span className={`goal-status-badge is-${sessionGoal.reviewStatus}`}>
              {REVIEW_STATUS_LABELS[sessionGoal.reviewStatus]}
            </span>
          </div>
          <div className="plan-pane-head-actions">
            <button
              type="button"
              className="goal-bar-btn is-ghost"
              disabled={submitting !== null || disabled}
              onClick={() => void runAction("clear")}
            >
              Clear
            </button>
            <button
              type="button"
              className="ws-btn"
              aria-label="Close plan review"
              onClick={onClose}
            >
              {phone ? "Close" : "×"}
            </button>
          </div>
        </header>
      )}

      <div className="plan-pane-body">
        {sessionGoal.goal && (
          <section>
            <div className="plan-section-label">Session Goal</div>
            <div className="plan-goal-card">{sessionGoal.goal}</div>
          </section>
        )}

        {totalCount > 0 && (
          <section>
            <div className="plan-progress-head">
              <span className="plan-section-label" style={{ marginBottom: 0 }}>
                Checklist
              </span>
              <span className="goal-bar-progress">
                {completedCount}/{totalCount} ({progressPct}%)
              </span>
            </div>
            <div className="plan-progress-bar" aria-hidden="true">
              <div className="plan-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
            <ol className="plan-step-list">
              {sessionGoal.steps.map((step, index) => (
                <li key={`${index}-${step.content}`} className={`plan-step-item is-${step.status}`}>
                  <span className="plan-step-icon" aria-hidden="true">
                    {STEP_ICON[step.status]}
                  </span>
                  <span>{step.content}</span>
                </li>
              ))}
            </ol>
          </section>
        )}

        {sessionGoal.planDocument && (
          <section>
            <div className="plan-section-label">Plan Details</div>
            <div className="plan-doc-box">
              <MarkdownContent text={sessionGoal.planDocument} />
            </div>
          </section>
        )}

        {sessionGoal.reviewNote && (
          <section>
            <div className="plan-section-label">Latest Review Note</div>
            <div className="plan-note-callout">{sessionGoal.reviewNote}</div>
          </section>
        )}
      </div>

      <footer className="plan-pane-footer">
        <textarea
          className="plan-note-input"
          aria-label="Plan revision or approval note"
          placeholder="Optional note or requested plan changes..."
          value={note}
          disabled={submitting !== null || disabled}
          onChange={(e) => setNote(e.target.value)}
        />
        {error && (
          <div className="plan-error" role="alert">
            {error}
          </div>
        )}
        <div className="plan-footer-actions">
          <button
            type="button"
            className="plan-action-btn is-approve"
            disabled={submitting !== null || disabled}
            onClick={() => void runAction("approve")}
          >
            {submitting === "approve"
              ? "Sending..."
              : busy
                ? "Approve (Queue)"
                : "Approve & Run"}
          </button>
          <button
            type="button"
            className="plan-action-btn is-revise"
            disabled={submitting !== null || disabled}
            onClick={() => void runAction("revise")}
          >
            {submitting === "revise"
              ? "Sending..."
              : busy
                ? "Request Changes (Queue)"
                : "Request Changes"}
          </button>
        </div>
      </footer>
    </aside>
  );

  if (!phone) return content;

  return (
    <div
      className="plan-sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Plan Review"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {content}
    </div>
  );
}
