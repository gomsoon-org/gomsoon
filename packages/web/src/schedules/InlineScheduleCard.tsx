/** Inline interactive schedule card rendered inside the chat timeline. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ChatToolCall, ScheduleSummary } from "@gomsoon/protocol";
import { actOnSchedule, fetchSchedules } from "../api";
import { useNow } from "../lib/use-now";
import {
  describeScheduleTiming,
  formatHeroTime,
  isEndedStatus,
  scheduleBadge,
  scheduleName,
} from "./format";
import { extractInlineSchedules, type InlineScheduleSnapshot } from "./inline-schedule";
import "./inline-schedule.css";

export interface InlineScheduleStoreValue {
  schedules: Readonly<Record<string, ScheduleSummary>>;
  /** Incremented after every successful fetch from the daemon. */
  syncedSeq: number;
  ensureLoaded: () => void;
  refresh: () => Promise<void>;
}

const DEFAULT_STORE: InlineScheduleStoreValue = {
  schedules: {},
  syncedSeq: 0,
  ensureLoaded: () => {},
  refresh: async () => {},
};

export const InlineScheduleContext = createContext<InlineScheduleStoreValue>(DEFAULT_STORE);

export function InlineScheduleProvider({
  revision,
  hostKey,
  children,
}: {
  revision: number;
  hostKey: string | null;
  children: React.ReactNode;
}) {
  const [schedules, setSchedules] = useState<Record<string, ScheduleSummary>>({});
  const [syncedSeq, setSyncedSeq] = useState(0);
  const wantedRef = useRef(false);
  const seqRef = useRef(0);

  const refresh = useCallback(async () => {
    wantedRef.current = true;
    const seq = ++seqRef.current;
    try {
      const list = await fetchSchedules();
      if (seq !== seqRef.current) return;
      const map: Record<string, ScheduleSummary> = {};
      for (const item of list) map[item.id] = item;
      setSchedules(map);
      setSyncedSeq((n) => n + 1);
    } catch {
      if (seq === seqRef.current && syncedSeq === 0) wantedRef.current = false;
    }
  }, [syncedSeq]);

  const ensureLoaded = useCallback(() => {
    if (wantedRef.current) return;
    void refresh();
  }, [refresh]);

  useEffect(() => {
    seqRef.current += 1;
    wantedRef.current = false;
    setSchedules({});
    setSyncedSeq(0);
  }, [hostKey]);

  useEffect(() => {
    if (wantedRef.current) void refresh();
  }, [revision, refresh]);

  const value = useMemo<InlineScheduleStoreValue>(
    () => ({ schedules, syncedSeq, ensureLoaded, refresh }),
    [schedules, syncedSeq, ensureLoaded, refresh],
  );

  return (
    <InlineScheduleContext.Provider value={value}>
      {children}
    </InlineScheduleContext.Provider>
  );
}

function InlineScheduleCardItem({ snapshot }: { snapshot: InlineScheduleSnapshot }) {
  const store = useContext(InlineScheduleContext);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mountSeq] = useState(() => store.syncedSeq);
  const refetchedMissingRef = useRef(false);

  const live = store.schedules[snapshot.id];

  useEffect(() => {
    store.ensureLoaded();
  }, [store]);

  // If the store was already loaded before this schedule was created, refetch once before treating it as deleted.
  useEffect(() => {
    if (live || refetchedMissingRef.current || store.syncedSeq === 0) return;
    refetchedMissingRef.current = true;
    void store.refresh();
  }, [live, store]);

  const deleted = !live && store.syncedSeq > mountSeq;
  const kind = live ? live.kind : snapshot.kind;
  const status = deleted ? "canceled" : live ? live.status : snapshot.status;
  const running = live ? live.running : snapshot.running;
  const ended = deleted || isEndedStatus(status);

  const nowMs = useNow(!ended);
  const now = useMemo(() => new Date(nowMs), [nowMs]);

  const timeZone = live ? live.timeZone : snapshot.timeZone;
  const cron = live ? live.cron : snapshot.cron;
  const runAt = live ? live.runAt : snapshot.runAt;
  const nextRunAt = live ? live.nextRunAt : snapshot.nextRunAt;
  const name = scheduleName({
    name: live ? live.name : snapshot.name,
    prompt: live ? live.prompt : snapshot.prompt,
  });
  const promptText = live ? live.prompt : snapshot.prompt;

  const badge = deleted ? "Deleted" : scheduleBadge({ status, running });
  const heroIso = nextRunAt ?? runAt;
  const hero = formatHeroTime(heroIso, timeZone, now);
  const cadenceLabel =
    status === "canceled"
      ? deleted
        ? "Deleted"
        : "Canceled"
      : status === "completed"
        ? "Completed"
        : status === "paused"
          ? kind === "once"
            ? "Paused · Once"
            : "Paused"
          : kind === "once"
            ? `${hero.day} · Once`
            : `${hero.day} · Recurring`;

  const runAction = async (action: "run" | "pause" | "resume" | "cancel") => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await actOnSchedule(snapshot.id, action);
      await store.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`sch-inline-card${status === "paused" ? " is-paused" : ""}${ended ? " is-ended" : ""}`}
      data-schedule-id={snapshot.id}
      role="region"
      aria-label={`Schedule: ${name}`}
    >
      <div className="sch-inline-time">
        <div className="sch-inline-clock gm-mono">{hero.clock}</div>
        <div className="sch-inline-day">{cadenceLabel}</div>
        <div className="sch-inline-tz" title={timeZone}>
          {timeZone}
        </div>
      </div>
      <div className="sch-inline-body">
        <div className="sch-inline-head">
          <strong className="sch-inline-title" title={name}>
            {name}
          </strong>
          <span className={`sch-badge ${badge.toLowerCase()}`}>{badge}</span>
        </div>
        <div className="sch-inline-meta">
          {describeScheduleTiming({ kind, cron, runAt, timeZone }, now)}
        </div>
        {promptText && promptText !== name && (
          <div className="sch-inline-prompt" title={promptText}>
            {promptText}
          </div>
        )}
        {error && (
          <div className="sch-inline-error" role="alert">
            {error}
          </div>
        )}
        {!ended && (
          <div className="sch-inline-actions">
            <button
              type="button"
              className="sch-inline-btn primary"
              disabled={busy || running}
              onClick={() => void runAction("run")}
            >
              Run now
            </button>
            <button
              type="button"
              className="sch-inline-btn"
              disabled={busy}
              onClick={() => void runAction(status === "paused" ? "resume" : "pause")}
            >
              {status === "paused" ? "Resume" : "Pause"}
            </button>
            <button
              type="button"
              className="sch-inline-btn danger"
              disabled={busy}
              onClick={() => void runAction("cancel")}
            >
              Cancel
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function InlineScheduleCards({
  calls,
}: {
  calls: readonly ChatToolCall[];
}) {
  const items = useMemo(() => extractInlineSchedules(calls), [calls]);
  if (items.length === 0) return null;
  return (
    <div className="sch-inline-list">
      {items.map((snapshot) => (
        <InlineScheduleCardItem key={snapshot.id} snapshot={snapshot} />
      ))}
    </div>
  );
}
