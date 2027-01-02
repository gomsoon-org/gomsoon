/** The list of schedules beside the one that is open; on a phone, one after the other. */
import { useEffect, useRef, useState } from "react";
import type {
  ChatSessionState,
  ProviderCatalogSnapshot,
  Schedule,
  ScheduleSummary,
  WorkspaceRecord,
} from "@gomsoon/protocol";
import { actOnSchedule, deleteSchedule, fetchSchedule, fetchSchedules } from "../api";
import { MenuIcon } from "../sidebar/SidebarIcons";
import {
  describeScheduleTiming,
  isEndedStatus,
  lastRunNote,
  nextRunText,
  scheduleBadge,
  scheduleName,
} from "./format";
import { Badge, ScheduleDetail, type ScheduleAction } from "./ScheduleDetail";
import { ScheduleFormDialog } from "./ScheduleFormDialog";
import { useBackHandler } from "../lib/back-stack";
import "./schedules.css";

export type ScheduleFilter = "active" | "ended";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function filterSchedules(
  schedules: readonly ScheduleSummary[],
  filter: ScheduleFilter,
): ScheduleSummary[] {
  return schedules.filter((s) => isEndedStatus(s.status) === (filter === "ended"));
}

export function ScheduleList(props: {
  schedules: readonly ScheduleSummary[];
  chats: Record<string, ChatSessionState>;
  shownId: string | null;
  now: Date;
  onOpen: (id: string) => void;
}) {
  return (
    <ul className="sch-list">
      {props.schedules.map((schedule) => {
        const note = lastRunNote(schedule.lastRun, props.chats);
        return (
          <li key={schedule.id}>
            <button
              type="button"
              className="sch-row"
              data-schedule={schedule.id}
              aria-current={schedule.id === props.shownId ? "true" : undefined}
              onClick={() => props.onOpen(schedule.id)}
            >
              <span className="sch-row-head">
                <b>{scheduleName(schedule)}</b>
                <Badge kind={scheduleBadge(schedule)} />
              </span>
              <span className="sch-muted">{describeScheduleTiming(schedule, props.now)}</span>
              <span className="sch-muted">Next: {nextRunText(schedule, props.now)}</span>
              {note && <span className={`sch-row-note ${note.kind}`}>{note.text}</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** The current time, often enough that "Today" and run lengths stay true. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 10_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

export interface SchedulesScreenProps {
  /** Goes up whenever the daemon says schedules changed. */
  revision: number;
  openId: string | null;
  onOpenIdChange: (id: string | null) => void;
  narrow: boolean;
  sidebarHidden: boolean;
  onShowSidebar: () => void;
  onClose: () => void;
  workspaces: readonly WorkspaceRecord[];
  catalogs: readonly ProviderCatalogSnapshot[];
  chats: Record<string, ChatSessionState>;
  onOpenChat: (sessionId: string) => void;
}

export function SchedulesScreen(props: SchedulesScreenProps) {
  const { revision, openId, onOpenIdChange, narrow } = props;
  const now = useNow();
  const [schedules, setSchedules] = useState<ScheduleSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [detail, setDetail] = useState<Schedule | null>(null);
  const [filter, setFilter] = useState<ScheduleFilter>("active");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ schedule: Schedule | null } | null>(null);
  // Bumped by this screen's own changes, so that it does not wait for the daemon to say so.
  const [ownChanges, setOwnChanges] = useState(0);
  const reload = () => setOwnChanges((n) => n + 1);

  const visible = filterSchedules(schedules ?? [], filter);
  const opened = schedules?.some((s) => s.id === openId) ? openId : null;
  // A wide screen always has something open; a phone shows the list until a row is tapped.
  const shownId = opened ?? (narrow ? null : (visible[0]?.id ?? null));

  // The screen first, so that back closes a phone's open schedule before the screen.
  useBackHandler(true, props.onClose);
  useBackHandler(narrow && opened !== null, () => onOpenIdChange(null));

  useEffect(() => {
    let stale = false;
    fetchSchedules().then(
      (list) => {
        if (stale) return;
        setSchedules(list);
        setListError(null);
      },
      (error: unknown) => !stale && setListError(message(error)),
    );
    return () => {
      stale = true;
    };
  }, [revision, ownChanges]);

  useEffect(() => {
    if (!shownId) return;
    let stale = false;
    fetchSchedule(shownId).then(
      (schedule) => {
        if (stale) return;
        setDetail(schedule);
        setLoadError(null);
      },
      (error: unknown) => !stale && setLoadError(message(error)),
    );
    return () => {
      stale = true;
    };
  }, [shownId, revision, ownChanges]);

  useEffect(() => {
    setActionError(null);
    setLoadError(null);
  }, [shownId]);

  // On a phone the list and a schedule replace each other, and the focus has to follow.
  const screenRef = useRef<HTMLDivElement>(null);
  const lastShown = useRef(shownId);
  useEffect(() => {
    const previous = lastShown.current;
    lastShown.current = shownId;
    if (!narrow || previous === shownId) return;
    const target = shownId ? ".sch-detail" : `[data-schedule="${previous}"]`;
    screenRef.current?.querySelector<HTMLElement>(target)?.focus();
  }, [narrow, shownId]);

  const change = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    try {
      await work();
    } catch (error) {
      setActionError(message(error));
    } finally {
      setBusy(false);
      reload();
    }
  };

  const shown = detail && detail.id === shownId ? detail : null;
  const showDetail = !narrow || shownId !== null;
  const showList = !narrow || shownId === null;

  return (
    <div className="sch-screen" ref={screenRef}>
      <header className="sch-top">
        {(narrow || props.sidebarHidden) && (
          <button
            type="button"
            className="sb-icon-btn"
            aria-label="Open sidebar"
            onClick={props.onShowSidebar}
          >
            <MenuIcon size={17} />
          </button>
        )}
        {narrow && shownId !== null && (
          <button
            type="button"
            className="sb-icon-btn sch-back"
            aria-label="Back to all schedules"
            onClick={() => onOpenIdChange(null)}
          >
            ‹
          </button>
        )}
        <h1>Schedules</h1>
        {/* They act on the list, which a phone does not show beside a schedule. */}
        {showList && (
          <>
            <div className="sch-filter" role="group" aria-label="Which schedules">
              {(["active", "ended"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={filter === value}
                  onClick={() => {
                    setFilter(value);
                    onOpenIdChange(null);
                  }}
                >
                  {value === "active" ? "Active" : "Ended"}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="gm-primary-btn"
              onClick={() => setEditing({ schedule: null })}
            >
              New schedule
            </button>
          </>
        )}
      </header>

      {listError && (
        <div className="gm-banner error sch-load-error" role="alert">
          <span>{listError}</span>
          <button type="button" className="gm-ghost-btn" onClick={reload}>
            Retry
          </button>
        </div>
      )}

      {schedules === null ? (
        !listError && <p className="sch-muted sch-empty">Loading…</p>
      ) : visible.length === 0 && shownId === null ? (
        <p className="sch-muted sch-empty">
          {filter === "ended"
            ? "No ended schedules."
            : schedules.length > 0
              ? "No active schedules."
              : "No schedules yet. A schedule starts a new chat with your prompt at the times you set."}
        </p>
      ) : (
        <div className="sch-split">
          {showList && (
            <div className="sch-list-pane">
              <ScheduleList
                schedules={visible}
                chats={props.chats}
                shownId={shownId}
                now={now}
                onOpen={onOpenIdChange}
              />
            </div>
          )}
          {showDetail && (
            <section className="sch-detail" aria-label="Schedule details" tabIndex={-1}>
              {shown ? (
                <ScheduleDetail
                  key={shown.id}
                  schedule={shown}
                  now={now}
                  busy={busy}
                  error={actionError ?? loadError}
                  workspaces={props.workspaces}
                  catalogs={props.catalogs}
                  chats={props.chats}
                  onAction={(action: ScheduleAction) =>
                    void change(() => actOnSchedule(shown.id, action))
                  }
                  onEdit={() => setEditing({ schedule: shown })}
                  onDelete={() =>
                    void change(async () => {
                      await deleteSchedule(shown.id);
                      onOpenIdChange(null);
                    })
                  }
                  onOpenChat={props.onOpenChat}
                />
              ) : (
                <p className="sch-muted" role={loadError ? "alert" : "status"}>
                  {actionError ?? loadError ?? (shownId ? "Loading…" : "")}
                </p>
              )}
            </section>
          )}
        </div>
      )}

      {editing && (
        <ScheduleFormDialog
          schedule={editing.schedule}
          workspaces={props.workspaces}
          catalogs={props.catalogs}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            setEditing(null);
            setDetail(saved);
            setFilter(saved.status === "completed" ? "ended" : "active");
            onOpenIdChange(saved.id);
            reload();
          }}
        />
      )}
    </div>
  );
}
