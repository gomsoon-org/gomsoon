import type { ChatPlan, ChatThought, ChatToolCall, ChatToolKind } from "@gomsoon/protocol";
import { inferToolKind } from "./conversation";
import { MarkdownContent } from "./MarkdownContent";

const KIND_BADGE: Record<ChatToolKind, string | null> = {
  command: "Command",
  read: "Read",
  edit: "Edit",
  search: "Search",
  subagent: "Subagent",
  plan: "Plan",
  other: null,
};

const PLAN_ICON: Record<ChatPlan["entries"][number]["status"], string> = {
  completed: "✓",
  in_progress: "●",
  failed: "✕",
  skipped: "–",
  pending: "○",
};

function ToolDetails({ call }: { call: ChatToolCall }) {
  const kind = inferToolKind(call);
  const badge = KIND_BADGE[kind];
  const target = call.summary || (badge ? call.name : "");
  return (
    <details className={`ws-tool-card ${call.status}`}>
      <summary>
        <span className="ws-tool-summary-left">
          <span className={`ws-dot ${call.status}`} aria-hidden="true" />
          {badge ? (
            <span className={`ws-tool-badge kind-${kind}`}>{badge}</span>
          ) : (
            <strong className="gm-mono">{call.name}</strong>
          )}
          {target && <span className="gm-mono ws-tool-target">{target}</span>}
        </span>
        <span className="gm-mono ws-tool-status">{call.status}</span>
      </summary>
      {(call.input || call.output) && (
        <div className="ws-tool-body gm-mono">
          {call.input && (
            <div>
              <div className="ws-tool-section-label">Input</div>
              <pre>{call.input}</pre>
            </div>
          )}
          {call.output && (
            <div>
              <div className="ws-tool-section-label">Output</div>
              <pre>{call.output}</pre>
            </div>
          )}
        </div>
      )}
    </details>
  );
}

function ThoughtPill({ thoughts, streaming }: { thoughts: ChatThought[]; streaming: boolean }) {
  if (!thoughts.length) return null;
  const active = streaming && thoughts.some((t) => !t.done);
  const label = active
    ? "Thinking…"
    : thoughts.length > 1
      ? `Thoughts (${thoughts.length})`
      : "Thought";
  return (
    <details className="ws-thought-pill">
      <summary>
        <span className={`ws-dot ${active ? "running" : "done"}`} aria-hidden="true" />
        <span>{label}</span>
      </summary>
      <div className="ws-thought-body">
        {thoughts.map((t) => (
          <p key={t.id} className="ws-thought-text">
            {t.text}
          </p>
        ))}
      </div>
    </details>
  );
}

function PlanCard({ plan }: { plan: ChatPlan }) {
  if (!plan.entries.length) return null;
  const doneCount = plan.entries.filter((e) => e.status === "completed").length;
  return (
    <section className="ws-plan-card" aria-label="Task plan">
      <div className="ws-plan-head">
        <span>Plan</span>
        <span className="gm-mono ws-plan-count">
          {doneCount} / {plan.entries.length}
        </span>
      </div>
      <ul className="ws-plan-list">
        {plan.entries.map((entry, idx) => (
          <li key={`${idx}-${entry.content}`} className={`ws-plan-item ${entry.status}`}>
            <span className="ws-plan-icon" aria-hidden="true">
              {PLAN_ICON[entry.status]}
            </span>
            <span>{entry.content}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ToolActivity({
  calls,
  thoughts = [],
  plan,
  streaming,
  work,
  notes,
  cwd,
}: {
  calls: ChatToolCall[];
  thoughts?: ChatThought[];
  plan?: ChatPlan;
  streaming: boolean;
  work: { text: string; failed: number };
  notes: string[];
  cwd?: string;
}) {
  const activeCalls = calls.filter((c) => c.status === "running" || c.status === "pending");
  const activeThought = streaming && thoughts.some((t) => !t.done);
  const activePlanIndex = plan?.entries.findIndex((e) => e.status === "in_progress") ?? -1;
  const activePlanEntry = activePlanIndex >= 0 ? plan!.entries[activePlanIndex] : undefined;

  const working = streaming || activeCalls.length > 0;
  const status = working ? "Working" : work.failed ? "Finished with errors" : "Completed";
  const actionCount = `${calls.length} ${calls.length === 1 ? "action" : "actions"}`;
  const summaryText = work.text ? `${status} · ${actionCount} · ${work.text}` : `${status} · ${actionCount}`;
  const hasDrawer = calls.length > 0 || notes.length > 0;

  const showLiveBanner = streaming && (activeCalls.length > 0 || Boolean(activePlanEntry) || activeThought);
  const liveHeadline = activePlanEntry
    ? `${activePlanEntry.content} (${activePlanIndex + 1}/${plan!.entries.length})`
    : activeCalls.length > 0
      ? work.text || "Working"
      : "Thinking…";

  return (
    <>
      {showLiveBanner && (
        <div className="ws-live-banner" role="status" aria-live="polite">
          <div className="ws-live-top">
            <span className="ws-live-title">
              <span className="ws-dot running" aria-hidden="true" />
              <span>{liveHeadline}</span>
            </span>
            {calls.length > 0 && <span className="gm-mono ws-live-count">{actionCount}</span>}
          </div>
          {thoughts.length > 0 && <ThoughtPill thoughts={thoughts} streaming={true} />}
          {activeCalls.slice(-2).map((c) => (
            <ToolDetails key={`live-${c.id}`} call={c} />
          ))}
        </div>
      )}

      {!showLiveBanner && !hasDrawer && thoughts.length > 0 && (
        <ThoughtPill thoughts={thoughts} streaming={streaming} />
      )}

      {hasDrawer && (
        <details className="ws-activity">
          <summary>
            <span>{summaryText}</span>
            {work.failed > 0 && <strong>{work.failed} failed</strong>}
          </summary>
          {!showLiveBanner && thoughts.length > 0 && (
            <ThoughtPill thoughts={thoughts} streaming={streaming} />
          )}
          {notes.map((text, i) => (
            <MarkdownContent key={i} text={text} cwd={cwd} />
          ))}
          {calls.map((c) => (
            <ToolDetails key={c.id} call={c} />
          ))}
        </details>
      )}

      {plan && plan.entries.length > 0 && <PlanCard plan={plan} />}
    </>
  );
}
