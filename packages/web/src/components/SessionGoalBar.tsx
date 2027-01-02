import type { SessionGoalState, SessionPlanReviewStatus } from "@gomsoon/protocol";
import "./session-goal.css";

export const REVIEW_STATUS_LABELS: Record<SessionPlanReviewStatus, string> = {
  pending: "Pending review",
  approved: "Approved",
  revision_requested: "Changes requested",
};

export interface SessionGoalBarProps {
  sessionGoal?: SessionGoalState;
  collapsed: boolean;
  planOpen: boolean;
  clearing?: boolean;
  onToggleCollapsed: () => void;
  onTogglePlan: () => void;
  onClear: () => void;
}

export function SessionGoalBar({
  sessionGoal,
  collapsed,
  planOpen,
  clearing = false,
  onToggleCollapsed,
  onTogglePlan,
  onClear,
}: SessionGoalBarProps) {
  if (!sessionGoal) return null;
  const completedCount = sessionGoal.steps.filter((s) => s.status === "completed").length;
  const totalCount = sessionGoal.steps.length;
  const summary =
    sessionGoal.goal?.trim() ||
    sessionGoal.steps.find((s) => s.status === "in_progress")?.content ||
    "Session plan";

  return (
    <div
      className={`goal-bar${collapsed ? " is-collapsed" : ""}`}
      role="region"
      aria-label="Session goal"
    >
      <span className="goal-bar-icon" aria-hidden="true">◎</span>
      {!collapsed && <span className="goal-bar-label">Goal</span>}
      <span className="goal-bar-text" title={summary}>
        {summary}
      </span>
      {totalCount > 0 && (
        <span className="goal-bar-progress" aria-label={`${completedCount} of ${totalCount} steps completed`}>
          {completedCount}/{totalCount}
        </span>
      )}
      {!collapsed && (
        <span className={`goal-status-badge is-${sessionGoal.reviewStatus}`}>
          {REVIEW_STATUS_LABELS[sessionGoal.reviewStatus]}
        </span>
      )}
      <div className="goal-bar-actions">
        <button
          type="button"
          className={`goal-bar-btn${planOpen ? " is-active" : ""}`}
          aria-pressed={planOpen}
          onClick={onTogglePlan}
        >
          {planOpen ? "Hide plan" : "Plan"}
        </button>
        <button
          type="button"
          className="goal-bar-btn is-ghost"
          aria-expanded={!collapsed}
          aria-label={collapsed ? "Expand goal bar" : "Collapse goal bar"}
          title={collapsed ? "Expand goal bar" : "Collapse goal bar"}
          onClick={onToggleCollapsed}
        >
          {collapsed ? "▾" : "▴"}
        </button>
        <button
          type="button"
          className="goal-bar-btn is-ghost"
          aria-label="Clear session goal"
          title="Clear session goal"
          disabled={clearing}
          onClick={onClear}
        >
          ×
        </button>
      </div>
    </div>
  );
}
