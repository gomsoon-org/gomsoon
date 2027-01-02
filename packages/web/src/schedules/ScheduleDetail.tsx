/** One schedule: what it does, when, and how its runs went. */
import { useLayoutEffect, useRef, useState } from "react";
import type {
  ChatSessionState,
  ProviderCatalogSnapshot,
  Schedule,
  ScheduleRun,
  WorkspaceRecord,
} from "@gomsoon/protocol";
import { modeText } from "../lib/chat-options";
import { providerName } from "../lib/provider-labels";
import { modelOptions } from "../lib/providers";
import {
  describeScheduleTiming,
  formatDuration,
  formatEndDate,
  formatWhen,
  isEndedStatus,
  nextRunText,
  scheduleBadge,
  scheduleName,
  type ScheduleBadge,
  waitingFor,
} from "./format";
import { useBackHandler } from "../lib/back-stack";

/** A longer prompt is folded, so that the run history stays within reach. */
const FOLDED_PROMPT_CHARS = 240;

export type ScheduleAction = "run" | "pause" | "resume" | "cancel";

export function Badge({ kind }: { kind: ScheduleBadge | "Succeeded" | "Failed" }) {
  return <span className={`sch-badge ${kind.toLowerCase()}`}>{kind}</span>;
}

function chips(
  schedule: Schedule,
  workspaces: readonly WorkspaceRecord[],
  catalogs: readonly ProviderCatalogSnapshot[],
  now: Date,
): string[] {
  const models = catalogs.find((c) => c.provider === schedule.provider)?.models ?? [];
  const listed = modelOptions(schedule.provider, models, schedule.model ?? undefined);
  const model = listed.find((m) => m.id === schedule.model)?.label ?? schedule.model;
  const provider = providerName(schedule.provider);
  const mode = `Permissions: ${modeText(schedule.provider, schedule.mode).label}`;
  const limit = schedule.maxRuns;
  return [
    workspaces.find((w) => w.cwd === schedule.cwd)?.name ?? schedule.cwd,
    model ? `${provider} · ${model}` : provider,
    ...(schedule.reasoningEffort ? [`${schedule.reasoningEffort} effort`] : []),
    mode,
    ...(schedule.sandboxMode === "workspace-write"
      ? ["OS sandbox: Workspace-Write"]
      : schedule.sandboxMode === "off"
        ? ["OS sandbox: Off"]
        : []),
    schedule.timeZone,
    ...(limit === null ? [] : [`${schedule.runCount} of ${limit} runs used`]),
    ...(schedule.endDate
      ? [`Until ${formatEndDate(schedule.endDate, schedule.timeZone, now)}`]
      : []),
    schedule.archiveOnFinish ? "Archive chat when finished" : "Keep chat when finished",
  ];
}

function RunRow(props: {
  run: ScheduleRun;
  timeZone: string;
  now: Date;
  chats: Record<string, ChatSessionState>;
  onOpenChat: (sessionId: string) => void;
}) {
  const { run, timeZone, now } = props;
  const kind =
    run.status === "running" ? "Running" : run.status === "failed" ? "Failed" : "Succeeded";
  const note = run.error ?? waitingFor(run, props.chats);
  const started = formatWhen(run.startedAt, timeZone, now);
  return (
    <li className="sch-run">
      <span className="sch-run-time">{started}</span>
      <span className="sch-run-length">{formatDuration(run.startedAt, run.endedAt, now)}</span>
      <span className="sch-run-result">
        <Badge kind={kind} />
        {note && <span className="sch-muted">{note}</span>}
      </span>
      {run.sessionId && (
        <button
          type="button"
          className="sch-link sch-run-chat"
          aria-label={`Open chat of the run from ${started}`}
          onClick={() => props.onOpenChat(run.sessionId!)}
        >
          Open chat →
        </button>
      )}
    </li>
  );
}

function Prompt({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > FOLDED_PROMPT_CHARS;
  return (
    <div className="sch-prompt">
      {long && !open ? `${text.slice(0, FOLDED_PROMPT_CHARS).trimEnd()}… ` : text}
      {long && (
        <button
          type="button"
          className="sch-link sch-prompt-toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? "Show less" : `Show all (${text.length.toLocaleString("en-US")} characters)`}
        </button>
      )}
    </div>
  );
}

function DeleteDialog(props: { name: string; onCancel: () => void; onConfirm: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useBackHandler(true, props.onCancel);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="gm-dialog"
      aria-labelledby="sch-delete-title"
      aria-describedby="sch-delete-text"
      onCancel={(event) => {
        event.preventDefault();
        props.onCancel();
      }}
    >
      <div className="gm-dialog-card sch-confirm">
        <h2 id="sch-delete-title">Delete “{props.name}”?</h2>
        <p id="sch-delete-text">Its run history goes with it. Chats it started are kept.</p>
        <div className="sch-confirm-actions">
          <button type="button" className="gm-ghost-btn" onClick={props.onCancel}>
            Cancel
          </button>
          <button type="button" className="gm-ghost-btn sch-danger" onClick={props.onConfirm}>
            Delete
          </button>
        </div>
      </div>
    </dialog>
  );
}

export interface ScheduleDetailProps {
  schedule: Schedule;
  now: Date;
  busy: boolean;
  error: string | null;
  workspaces: readonly WorkspaceRecord[];
  catalogs: readonly ProviderCatalogSnapshot[];
  chats: Record<string, ChatSessionState>;
  onAction: (action: ScheduleAction) => void;
  onEdit: () => void;
  onDelete: () => void;
  onOpenChat: (sessionId: string) => void;
}

export function ScheduleDetail(props: ScheduleDetailProps) {
  const { schedule, now, busy } = props;
  const [confirming, setConfirming] = useState(false);
  const running = schedule.runs.some((run) => run.status === "running");
  const ended = isEndedStatus(schedule.status);
  const name = scheduleName(schedule);
  const badge = scheduleBadge({ status: schedule.status, running });
  return (
    <>
      <div className="sch-title">
        <h2>{name}</h2>
        <Badge kind={badge} />
      </div>
      <p className="sch-muted">
        {describeScheduleTiming(schedule, now)} ·{" "}
        {schedule.status === "active"
          ? `next ${nextRunText(schedule, now)}`
          : schedule.status === "paused"
            ? "paused"
            : schedule.status === "canceled"
              ? "canceled"
              : "ended"}
      </p>

      <div className="sch-actions">
        {!ended && (
          <>
            <button
              type="button"
              className="gm-primary-btn"
              disabled={busy || running}
              onClick={() => props.onAction("run")}
            >
              Run now
            </button>
            <button
              type="button"
              className="gm-ghost-btn"
              disabled={busy}
              onClick={() => props.onAction(schedule.status === "paused" ? "resume" : "pause")}
            >
              {schedule.status === "paused" ? "Resume" : "Pause"}
            </button>
            <button type="button" className="gm-ghost-btn" disabled={busy} onClick={props.onEdit}>
              Edit
            </button>
          </>
        )}
        <button
          type="button"
          className="gm-ghost-btn"
          disabled={busy}
          onClick={() => setConfirming(true)}
        >
          Delete
        </button>
      </div>
      {props.error && (
        <div className="gm-banner error" role="alert">
          {props.error}
        </div>
      )}

      <ul className="sch-chips" aria-label="Settings of this schedule">
        {chips(schedule, props.workspaces, props.catalogs, now).map((chip) => (
          <li key={chip}>{chip}</li>
        ))}
      </ul>

      <h3 className="sch-heading">Prompt</h3>
      <Prompt key={schedule.id} text={schedule.prompt} />

      <h3 className="sch-heading">Run history</h3>
      {schedule.runs.length === 0 ? (
        <p className="sch-muted">No runs yet.</p>
      ) : (
        <ul className="sch-runs">
          {schedule.runs.toReversed().map((run) => (
            <RunRow
              key={run.id}
              run={run}
              timeZone={schedule.timeZone}
              now={now}
              chats={props.chats}
              onOpenChat={props.onOpenChat}
            />
          ))}
        </ul>
      )}

      {confirming && (
        <DeleteDialog
          name={name}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            props.onDelete();
          }}
        />
      )}
    </>
  );
}
