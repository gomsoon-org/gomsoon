import { useContext, useEffect, useRef, useState } from "react";
import type { ActivityDisplay, ChatPlan, ChatThought, ChatToolCall, ChatToolKind } from "@gomsoon/protocol";
import { useNow } from "../lib/use-now";
import { extractToolSubagentId } from "../sidebar/subagents";
import { formatElapsed, inferToolKind } from "./conversation";
import { MarkdownContent } from "./MarkdownContent";
import { MaskedText } from "./MaskedText";
import { SubagentOpenContext } from "./SubagentsPane";
import { PluginToolCard } from "../plugins/app/surfaces";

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

const PLAN_STATUS_LABEL: Record<ChatPlan["entries"][number]["status"], string> = {
  completed: "Completed",
  in_progress: "In progress",
  failed: "Failed",
  skipped: "Skipped",
  pending: "Pending",
};

function parseIsoMs(iso?: string): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function sumThoughtDurationMs(thoughts: ChatThought[], streaming: boolean, nowMs: number): number | null {
  let total = 0;
  let counted = 0;
  for (const t of thoughts) {
    const start = parseIsoMs(t.startedAt);
    if (start === null) continue;
    const isLive = streaming && !t.done;
    const end = isLive ? nowMs : parseIsoMs(t.endedAt);
    if (end === null) continue;
    const delta = isLive ? Math.max(0, end - start) : end - start;
    if (delta < 0) continue;
    total += delta;
    counted++;
  }
  return counted > 0 ? total : null;
}

function ToolDetails({
  call,
  streaming,
  open,
  raw = false,
  onToggleOpen,
}: {
  call: ChatToolCall;
  streaming: boolean;
  open?: boolean;
  raw?: boolean;
  onToggleOpen?: (id: string, isOpen: boolean) => void;
}) {
  const onOpenSubagent = useContext(SubagentOpenContext);
  const [revealedHidden, setRevealedHidden] = useState(false);
  const [showRawDisplay, setShowRawDisplay] = useState(false);
  const hasPluginDisplay = Boolean(call.pluginDisplay);
  const display = raw || revealedHidden || showRawDisplay ? undefined : call.pluginDisplay;
  if (display?.hidden) {
    return (
      <div className={`ws-tool-card ws-tool-card-static ${call.status}`}>
        <span className="ws-tool-summary-left">
          <span className={`ws-dot ${call.status}`} aria-hidden="true" />
          <span className="gm-mono ws-tool-target">Tool call hidden by plugin</span>
        </span>
        <button
          type="button"
          className="pl-tool-raw-toggle"
          onClick={() => setRevealedHidden(true)}
        >
          Show raw
        </button>
      </div>
    );
  }
  const subagentId = onOpenSubagent ? extractToolSubagentId(call) : null;
  const kind = inferToolKind(call);
  const badge = display?.badge || KIND_BADGE[kind];
  const customTitle = display?.title;
  const target = display?.summary || call.summary || (badge && !customTitle ? call.name : "");
  const active = streaming && (call.status === "running" || call.status === "pending");
  const hasBody = Boolean(call.input || call.output);
  const effectiveOpen =
    open !== undefined
      ? open
      : display?.collapsed === false
        ? true
        : display?.collapsed === true
          ? false
          : undefined;
  const header = (
    <>
      <span className="ws-tool-summary-left">
        {active ? (
          <span className="ws-activity-spinner" aria-hidden="true" />
        ) : (
          <span className={`ws-dot ${call.status}`} aria-hidden="true" />
        )}
        {badge ? (
          <span className={`ws-tool-badge kind-${kind}`}>{badge}</span>
        ) : (
          <strong className="gm-mono">{customTitle || call.name}</strong>
        )}
        {badge && customTitle && <strong className="gm-mono">{customTitle}</strong>}
        {target && <span className="gm-mono ws-tool-target"><MaskedText text={target} idPrefix={`tool-sum-${call.id}`} /></span>}
      </span>
      <span className="gm-mono ws-tool-status">
        {!raw && hasPluginDisplay && (
          <>
            {display && <span className="pl-tool-plugin-mark">Plugin</span>}
            <button
              type="button"
              className="pl-tool-raw-toggle"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (revealedHidden) setRevealedHidden(false);
                else setShowRawDisplay((v) => !v);
              }}
            >
              {display ? "Show raw" : "Show plugin"}
            </button>
          </>
        )}
        {call.status}
        {subagentId && onOpenSubagent && (
          <button
            type="button"
            className="ws-tool-open-btn"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onOpenSubagent(subagentId);
            }}
          >
            Open →
          </button>
        )}
      </span>
    </>
  );
  if (!hasBody) {
    return <div className={`ws-tool-card ws-tool-card-static ${call.status}`}>{header}</div>;
  }
  return (
    <details
      className={`ws-tool-card ${call.status}`}
      open={effectiveOpen || undefined}
      onToggle={(e) => {
        onToggleOpen?.(call.id, (e.currentTarget as HTMLDetailsElement).open);
      }}
    >
      <summary>{header}</summary>
      <div className="ws-tool-body gm-mono">
        {call.input && (
          <div>
            <div className="ws-tool-section-label">Input</div>
            <pre><MaskedText text={call.input} idPrefix={`tool-in-${call.id}`} /></pre>
          </div>
        )}
        {call.output && (
          <div>
            <div className="ws-tool-section-label">Output</div>
            <pre><MaskedText text={call.output} idPrefix={`tool-out-${call.id}`} /></pre>
          </div>
        )}
      </div>
    </details>
  );
}

function ThoughtPill({
  thoughts,
  streaming,
  nowMs,
  open,
  onToggleOpen,
}: {
  thoughts: ChatThought[];
  streaming: boolean;
  nowMs: number;
  open?: boolean;
  onToggleOpen?: (id: string, isOpen: boolean) => void;
}) {
  if (!thoughts.length) return null;
  const active = streaming && thoughts.some((t) => !t.done);
  const durationMs = sumThoughtDurationMs(thoughts, streaming, nowMs);
  const elapsed = durationMs !== null ? formatElapsed(durationMs) : "";

  const label = active
    ? elapsed
      ? `Thinking… ${elapsed}`
      : "Thinking…"
    : elapsed
      ? `Thought for ${elapsed}`
      : thoughts.length > 1
        ? `Thoughts (${thoughts.length})`
        : "Thought";

  return (
    <details
      className="ws-thought-pill"
      open={open || undefined}
      onToggle={(e) => {
        onToggleOpen?.("thoughts", (e.currentTarget as HTMLDetailsElement).open);
      }}
    >
      <summary>
        {active ? (
          <span className="ws-activity-spinner" aria-hidden="true" />
        ) : (
          <span className="ws-dot done" aria-hidden="true" />
        )}
        <span className={active ? "ws-shimmer" : undefined}>{label}</span>
      </summary>
      <div className="ws-thought-body">
        {thoughts.map((t) => (
          <p key={t.id} className="ws-thought-text">
            <MaskedText text={t.text} idPrefix={`thought-${t.id}`} />
          </p>
        ))}
      </div>
    </details>
  );
}

function PlanList({ plan }: { plan: ChatPlan }) {
  return (
    <ul className="ws-plan-list">
      {plan.entries.map((entry, idx) => (
        <li
          key={`${idx}-${entry.content}`}
          className={`ws-plan-item ${entry.status}`}
          aria-current={entry.status === "in_progress" ? "step" : undefined}
        >
          <span className="ws-plan-icon" aria-hidden="true">
            {PLAN_ICON[entry.status]}
          </span>
          <span className="sr-only">{PLAN_STATUS_LABEL[entry.status]}: </span>
          <span><MaskedText text={entry.content} idPrefix={`plan-${idx}`} /></span>
        </li>
      ))}
    </ul>
  );
}

function PlanCard({ plan }: { plan: ChatPlan }) {
  const entries = plan.entries;
  const doneCount = entries.filter((e) => e.status === "completed").length;
  const allDone = entries.length > 0 && doneCount === entries.length;
  const [open, setOpen] = useState(!allDone);
  const [userToggled, setUserToggled] = useState(false);

  useEffect(() => {
    if (allDone && !userToggled) setOpen(false);
  }, [allDone, userToggled]);

  if (!entries.length) return null;
  return (
    <details
      className="ws-plan-card"
      open={open || undefined}
      onToggle={(e) => {
        const next = (e.currentTarget as HTMLDetailsElement).open;
        if (next !== open) {
          setUserToggled(true);
          setOpen(next);
        }
      }}
    >
      <summary className="ws-plan-head">
        <span>Plan</span>
        <span className="gm-mono ws-plan-count">
          {doneCount} / {entries.length}
        </span>
      </summary>
      <PlanList plan={plan} />
    </details>
  );
}

/** Compact plan strip docked directly above the composer while a turn is running. */
export function DockedPlanBar({ plan, paused = false }: { plan: ChatPlan; paused?: boolean }) {
  if (!plan.entries.length) return null;
  const doneCount = plan.entries.filter((e) => e.status === "completed").length;
  const activeIdx = plan.entries.findIndex((e) => e.status === "in_progress");
  const activeEntry = activeIdx >= 0 ? plan.entries[activeIdx] : plan.entries.find((e) => e.status === "pending");
  const stepLabel = activeEntry
    ? activeEntry.content
    : doneCount === plan.entries.length
      ? "All steps completed"
      : `${doneCount} of ${plan.entries.length} completed`;

  return (
    <details className="ws-docked-plan" aria-label={paused ? "Paused task plan" : "Active task plan"}>
      <summary>
        <span className="ws-docked-plan-left">
          {paused ? (
            <span className="ws-dot paused" aria-hidden="true" />
          ) : (
            <span className="ws-activity-spinner" aria-hidden="true" />
          )}
          <strong>
            Plan {activeIdx >= 0 ? `${activeIdx + 1}/${plan.entries.length}` : `${doneCount}/${plan.entries.length}`}
          </strong>
          {paused && <span className="ws-docked-plan-paused">Paused</span>}
          <span aria-hidden="true">·</span>
          <span className="ws-docked-plan-step">{stepLabel}</span>
        </span>
      </summary>
      <div className="ws-docked-plan-body">
        <PlanList plan={plan} />
      </div>
    </details>
  );
}

export function ToolActivity({
  agentId,
  calls,
  thoughts = [],
  plan,
  streaming,
  paused = false,
  hasText = false,
  work,
  notes,
  cwd,
  displayMode = "compact",
  startedAt,
  endedAt,
  pausedAt,
  interrupted = false,
  hostError = false,
}: {
  agentId?: string;
  calls: ChatToolCall[];
  thoughts?: ChatThought[];
  plan?: ChatPlan;
  streaming: boolean;
  paused?: boolean;
  hasText?: boolean;
  work: { text: string; summary?: string; failed: number };
  notes: string[];
  cwd?: string;
  displayMode?: ActivityDisplay;
  startedAt?: string;
  endedAt?: string;
  pausedAt?: string;
  interrupted?: boolean;
  hostError?: boolean;
}) {
  const [openIds, setOpenIds] = useState<Set<string>>(() => new Set());
  const [drawerOpen, setDrawerOpen] = useState(false);
  const working = streaming && !paused;
  const isLive = working || paused;
  // Sync drawerOpen synchronously during render on {isLive, displayMode} transitions so there is zero 1-frame flash.
  const [prevTransition, setPrevTransition] = useState({ isLive, displayMode });
  if (prevTransition.isLive !== isLive || prevTransition.displayMode !== displayMode) {
    setPrevTransition({ isLive, displayMode });
    if (prevTransition.isLive && !isLive && displayMode === "detailed") {
      setDrawerOpen(openIds.size > 0);
    } else if (isLive && prevTransition.displayMode === "detailed" && displayMode !== "detailed" && openIds.size > 0) {
      setDrawerOpen(true);
    }
  }
  const toggleCardOpen = (id: string, isOpen: boolean) => {
    setOpenIds((prev) => {
      const has = prev.has(id);
      if (has === isOpen) return prev;
      const next = new Set(prev);
      if (isOpen) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const activeCalls = working ? calls.filter((c) => c.status === "running" || c.status === "pending") : [];
  const activeThought = working && thoughts.some((t) => !t.done);
  const activePlanIndex = plan?.entries.findIndex((e) => e.status === "in_progress") ?? -1;
  const activePlanEntry = activePlanIndex >= 0 ? plan!.entries[activePlanIndex] : undefined;

  const nowMs = useNow(working || activeThought);
  const startMs = parseIsoMs(startedAt);
  const rawTurnMs =
    startMs === null
      ? null
      : working
        ? Math.max(0, nowMs - startMs)
        : (() => {
            const end = parseIsoMs(paused ? pausedAt : endedAt);
            return end !== null ? end - startMs : null;
          })();
  const elapsed = rawTurnMs !== null && rawTurnMs >= 0 ? formatElapsed(rawTurnMs) : "";

  const actionCount = calls.length > 0 ? `${calls.length} ${calls.length === 1 ? "action" : "actions"}` : "";
  const liveHeadline = paused
    ? "Paused · waiting for quota"
    : activeCalls.length > 0
      ? work.text || "Working"
      : activeThought
        ? "Thinking…"
        : activePlanEntry
          ? `${activePlanEntry.content} (${activePlanIndex + 1}/${plan!.entries.length})`
          : hasText
            ? "Writing…"
            : "Working…";

  const settledStatus = paused
    ? "Paused · waiting for quota"
    : interrupted
      ? elapsed
        ? `Interrupted after ${elapsed}`
        : "Interrupted"
      : hostError
        ? elapsed
          ? `Failed after ${elapsed}`
          : "Failed"
        : work.failed > 0
          ? elapsed
            ? `Worked for ${elapsed}`
            : "Finished with errors"
          : elapsed
            ? `Worked for ${elapsed}`
            : "Completed";

  const workSummary = work.summary ?? work.text;
  const hasDrawer = calls.length > 0 || notes.length > 0;
  const hasExpandable = hasDrawer || thoughts.length > 0;
  const showInlinePlan = Boolean(plan && plan.entries.length > 0 && !streaming && !paused);

  const liveMeta = [elapsed, actionCount].filter(Boolean).join(" · ");
  const settledSummary = [settledStatus, workSummary || actionCount].filter(Boolean).join(" · ");
  const statusDotClass = paused ? "paused" : work.failed > 0 || hostError || interrupted ? "error" : "done";

  const isDrawerOpen = (displayMode === "detailed" && isLive) || drawerOpen;
  const drawerBody = (
    <>
      {thoughts.length > 0 && (
        <ThoughtPill
          thoughts={thoughts}
          streaming={working}
          nowMs={nowMs}
          open={openIds.has("thoughts")}
          onToggleOpen={toggleCardOpen}
        />
      )}
      {notes.map((text, i) => (
        <MarkdownContent key={i} text={text} cwd={cwd} />
      ))}
      {calls.map((c) => {
        const cardOpen = openIds.has(c.id) ? true : undefined;
        const defaultCard = (
          <ToolDetails
            key={c.id}
            call={c}
            streaming={working}
            open={cardOpen}
            onToggleOpen={toggleCardOpen}
          />
        );
        if (!agentId || !isDrawerOpen || c.pluginDisplay?.hidden) return defaultCard;
        const rawCard = (
          <ToolDetails
            key={`${c.id}-raw`}
            call={c}
            streaming={working}
            open={cardOpen}
            raw
            onToggleOpen={toggleCardOpen}
          />
        );
        return (
          <PluginToolCard
            key={c.id}
            agentId={agentId}
            call={c}
            fallback={defaultCard}
            rawFallback={rawCard}
          />
        );
      })}
    </>
  );

  const handleDrawerToggle = (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    if (e.target !== e.currentTarget || (isLive && displayMode === "detailed")) return;
    const next = e.currentTarget.open;
    if (next !== drawerOpen) setDrawerOpen(next);
  };

  const hasCompactRight = work.failed > 0 || Boolean(isLive && liveMeta);
  const liveRow = (
    <div className="ws-live-row">
      <span className="ws-live-title">
        {working ? (
          <span className="ws-activity-spinner" aria-hidden="true" />
        ) : (
          <span className={`ws-dot ${statusDotClass}`} aria-hidden="true" />
        )}
        <span className={working ? "ws-shimmer" : undefined}>{liveHeadline}</span>
      </span>
      {liveMeta && <span className="gm-mono ws-live-count">{liveMeta}</span>}
    </div>
  );

  return (
    <>
      {displayMode === "balanced" && isLive ? liveRow : null}

      {hasExpandable ? (
        <details
          className={`ws-activity mode-${displayMode}${isLive && displayMode !== "balanced" ? " is-live" : ""}`}
          open={((displayMode === "detailed" && isLive) || drawerOpen) || undefined}
          onToggle={handleDrawerToggle}
        >
          {displayMode === "detailed" ? (
            <>
              <summary>
                <span>{workSummary || actionCount || "Thought"}</span>
              </summary>
              <div className="ws-stream-list">{drawerBody}</div>
            </>
          ) : displayMode === "balanced" ? (
            <>
              <summary>
                <span>{isLive ? workSummary || "Activity" : settledSummary}</span>
                {work.failed > 0 && <strong>{work.failed} failed</strong>}
              </summary>
              {drawerBody}
            </>
          ) : (
            <>
              <summary>
                <span className="ws-compact-left">
                  {working ? (
                    <>
                      <span className="ws-activity-spinner" aria-hidden="true" />
                      <span className="ws-shimmer ws-live-headline">{liveHeadline}</span>
                    </>
                  ) : (
                    <>
                      <span className={`ws-dot ${statusDotClass}`} aria-hidden="true" />
                      <span className="ws-compact-text">{settledSummary}</span>
                    </>
                  )}
                </span>
                {hasCompactRight && (
                  <span className="ws-compact-right">
                    {work.failed > 0 && <strong>{work.failed} failed</strong>}
                    {isLive && liveMeta && <span className="gm-mono ws-live-count">{liveMeta}</span>}
                  </span>
                )}
              </summary>
              {drawerBody}
            </>
          )}
        </details>
      ) : displayMode === "compact" && isLive ? (
        liveRow
      ) : null}

      {displayMode === "detailed" && (isLive || elapsed || hasExpandable) ? (
        <div className="ws-turn-footer">
          <span className="ws-turn-footer-left">
            {working ? (
              <>
                <span className="ws-activity-spinner" aria-hidden="true" />
                <span className="ws-shimmer ws-live-headline">{liveHeadline}</span>
                {elapsed && <span className="gm-mono ws-live-count">· {elapsed}</span>}
              </>
            ) : (
              <>
                <span className={`ws-dot ${statusDotClass}`} aria-hidden="true" />
                <span>{settledStatus}</span>
                {paused && elapsed && <span className="gm-mono ws-live-count">· {elapsed}</span>}
              </>
            )}
          </span>
          <span className="ws-turn-footer-right gm-mono">
            {work.failed > 0 && <strong className="ws-failed-badge">{work.failed} failed</strong>}
            {actionCount && <span>{actionCount}</span>}
          </span>
        </div>
      ) : null}

      {showInlinePlan && plan ? <PlanCard plan={plan} /> : null}
    </>
  );
}
