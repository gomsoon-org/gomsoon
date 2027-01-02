/** How schedule times and timing rules read on screen. */
import {
  localDate,
  nextRunAfter,
  parseCron,
  parseDurationMs,
  resolveOneShotAt,
  type CronExpression,
  type Schedule,
  type ScheduleSummary,
  validateTimeZone,
  type ChatSessionState,
  type ScheduleRun,
} from "@gomsoon/protocol";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 86_400_000;
/** More times of day than this read worse than the expression itself. */
const MAX_LISTED_TIMES = 8;

export const CRON_PRESETS = [
  { label: "Every hour", cron: "0 * * * *" },
  { label: "Every day at 09:00", cron: "0 9 * * *" },
  { label: "Weekdays at 09:00", cron: "0 9 * * 1-5" },
  { label: "Every Monday at 09:00", cron: "0 9 * * 1" },
  { label: "Day 1 of the month", cron: "0 9 1 * *" },
] as const;

const pad = (value: number) => String(value).padStart(2, "0");

function joinWords(words: string[]): string {
  if (words.length < 2) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

function describeDays(cron: CronExpression): string | null {
  // With neither field a star, a day that matches either one counts, so a full field means daily.
  const either = !cron.dayIsStar && !cron.weekdayIsStar;
  const allDays = cron.days.size === 31;
  const allWeekdays = cron.weekdays.size === 7;
  if (either && !allDays && !allWeekdays) return null;
  const everyDay = allDays || (either && allWeekdays);
  const everyWeekday = allWeekdays || (either && allDays);
  const everyMonth = cron.months.size === 12;
  if (everyDay && everyWeekday && everyMonth) return "Every day";
  if (everyDay && everyMonth) {
    // Monday first, so that a week reads in the order people say it.
    const days = [...cron.weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    if (days.join() === "1,2,3,4,5") return "Weekdays";
    if (days.length === 1) return `Every ${WEEKDAY_NAMES[days[0]!]}`;
    return joinWords(days.map((day) => WEEKDAYS[day]!));
  }
  if (everyDay || !everyWeekday) return null;
  const days = [...cron.days].sort((a, b) => a - b);
  if (days.length > MAX_LISTED_TIMES) return null;
  const listed = joinWords(days.map(String));
  if (everyMonth) return `${days.length === 1 ? "Day" : "Days"} ${listed} of the month`;
  const months = [...cron.months].sort((a, b) => a - b).map((month) => MONTHS[month - 1]!);
  return `${listed} ${joinWords(months)}`;
}

/** Plain words for the common shapes, and the expression itself for the rest. */
export function describeCron(expression: string): string {
  let cron: CronExpression;
  try {
    cron = parseCron(expression);
  } catch {
    return expression;
  }
  const [minute, hour] = expression.trim().split(/\s+/) as [string, string];
  const days = describeDays(cron);
  if (days === null) return expression;
  if (hour === "*") {
    const often = /^\*(?:\/(\d+))?$/.exec(minute);
    let every: string;
    // "Every N minutes" is only true when N divides the hour.
    if (often && 60 % Number(often[1] ?? 1) !== 0) return expression;
    if (often) every = often[1] && often[1] !== "1" ? `Every ${often[1]} minutes` : "Every minute";
    else if (cron.minutes.length === 1) {
      every = cron.minutes[0] === 0 ? "Every hour" : `Every hour at :${pad(cron.minutes[0]!)}`;
    } else return expression;
    return days === "Every day" ? every : `${every}, ${days}`;
  }
  if (cron.hours.length * cron.minutes.length > MAX_LISTED_TIMES) return expression;
  const times = cron.hours.flatMap((h) => cron.minutes.map((m) => `${pad(h)}:${pad(m)}`));
  return `${days} at ${times.join(", ")}`;
}

function clock(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).format(instant);
}

/** A moment as the schedule's own zone reads it: "Today 17:00", "Mon 28 Dec 10:00". */
export function formatWhen(iso: string, timeZone: string, now: Date): string {
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return iso;
  const date = localDate(instant, timeZone);
  const today = localDate(now, timeZone);
  const apart = Math.round((Date.parse(date) - Date.parse(today)) / DAY_MS);
  const time = clock(instant, timeZone);
  if (apart === 0) return `Today ${time}`;
  if (apart === 1) return `Tomorrow ${time}`;
  if (apart === -1) return `Yesterday ${time}`;
  return `${formatDate(date, today)} ${time}`;
}

/** A calendar date such as `2026-12-31`, with the year only when it is not this year. */
function formatDate(date: string, today: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  const year = day.getUTCFullYear();
  const words = `${WEEKDAYS[day.getUTCDay()]} ${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]}`;
  return year === Number(today.slice(0, 4)) ? words : `${words} ${year}`;
}

export function formatEndDate(date: string, timeZone: string, now: Date): string {
  return formatDate(date, localDate(now, timeZone));
}

export function formatDuration(startedAt: string, endedAt: string | null, now: Date): string {
  const end = endedAt === null ? now.getTime() : Date.parse(endedAt);
  const seconds = Math.max(0, Math.round((end - Date.parse(startedAt)) / 1000));
  if (Number.isNaN(seconds)) return "—";
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export type CronPreview = { error: string } | { times: string[] };

/** The next few times a schedule would run, worked out the same way the daemon does it. */
export function previewRuns(
  input: { cron: string; timeZone: string; endDate: string | null; runsLeft?: number | null },
  now: Date,
  count = 3,
): CronPreview {
  try {
    const cron = parseCron(input.cron);
    validateTimeZone(input.timeZone);
    const times: string[] = [];
    let after = now;
    const wanted = Math.min(count, input.runsLeft ?? count);
    while (times.length < wanted) {
      const next = nextRunAfter(cron, input.timeZone, after);
      if (!next) break;
      if (input.endDate && localDate(next, input.timeZone) > input.endDate) break;
      times.push(next.toISOString());
      after = next;
    }
    return { times };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function scheduleName(schedule: { name: string | null; prompt?: string | null }): string {
  const fallback = (schedule.prompt ?? "").split("\n", 1)[0]?.slice(0, 80).trim();
  return schedule.name || fallback || "Scheduled task";
}

export function describeScheduleTiming(
  schedule: Pick<Schedule, "kind" | "cron" | "runAt" | "timeZone">,
  now: Date,
): string {
  if (schedule.kind === "once") {
    return schedule.runAt ? `Once · ${formatWhen(schedule.runAt, schedule.timeZone, now)}` : "Once";
  }
  return schedule.cron ? describeCron(schedule.cron) : "Recurring";
}

export function formatHeroTime(
  iso: string | null,
  timeZone: string,
  now: Date,
): { clock: string; day: string; timeZone: string } {
  if (!iso) return { clock: "—", day: "No run", timeZone };
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return { clock: "—", day: iso, timeZone };
  const date = localDate(instant, timeZone);
  const today = localDate(now, timeZone);
  const apart = Math.round((Date.parse(date) - Date.parse(today)) / DAY_MS);
  const time = clock(instant, timeZone);
  const day =
    apart === 0
      ? "Today"
      : apart === 1
        ? "Tomorrow"
        : apart === -1
          ? "Yesterday"
          : formatDate(date, today);
  return { clock: time, day, timeZone };
}

export type OneShotPreview = { error: string } | { runAt: string };

export function previewOneShot(
  input: { mode: "after" | "at"; after: string; at: string; timeZone: string },
  now: Date,
): OneShotPreview {
  try {
    validateTimeZone(input.timeZone);
    const target =
      input.mode === "after"
        ? new Date(now.getTime() + parseDurationMs(input.after))
        : resolveOneShotAt(input.at, input.timeZone);
    if (target.getTime() <= now.getTime()) {
      return { error: "One-shot schedule time must be in the future." };
    }
    return { runAt: target.toISOString() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export type ScheduleBadge = "Running" | "Active" | "Paused" | "Canceled" | "Ended";

export function isEndedStatus(status: Schedule["status"]): boolean {
  return status === "completed" || status === "canceled";
}

export function scheduleBadge(schedule: Pick<ScheduleSummary, "status" | "running">): ScheduleBadge {
  if (schedule.running) return "Running";
  if (schedule.status === "canceled") return "Canceled";
  if (schedule.status === "completed") return "Ended";
  return schedule.status === "paused" ? "Paused" : "Active";
}

/** What a running run is stopped at, when it is not working. */
export function waitingFor(
  run: ScheduleRun,
  chats: Record<string, ChatSessionState>,
): string | null {
  const chat = run.sessionId ? chats[run.sessionId] : undefined;
  if (run.status !== "running" || !chat) return null;
  if (chat.status === "waiting_permission" || chat.pendingPermissions.length > 0) {
    return "waiting for your answer";
  }
  // Paired devices get the status without `quotaWait`.
  return chat.status === "waiting_for_quota" || chat.quotaWait ? "waiting for quota" : null;
}

/** What the list says about the latest run, only when it needs a look. */
export function lastRunNote(
  run: ScheduleRun | null,
  chats: Record<string, ChatSessionState>,
): { kind: "failed" | "waiting"; text: string } | null {
  if (!run) return null;
  if (run.status === "failed") {
    return { kind: "failed", text: run.error ? `Last run failed: ${run.error}` : "Last run failed" };
  }
  const waiting = waitingFor(run, chats);
  return waiting
    ? { kind: "waiting", text: waiting.charAt(0).toUpperCase() + waiting.slice(1) }
    : null;
}

/** When the next scheduled run comes, or why none does. */
export function nextRunText(
  schedule: Pick<ScheduleSummary, "status" | "nextRunAt" | "runPending" | "timeZone">,
  now: Date,
  viewerZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  if (schedule.status === "canceled") return "none, canceled";
  if (schedule.status === "completed") return "none, ended";
  if (schedule.status === "paused") return "none while paused";
  if (schedule.runPending) return "after this run";
  if (!schedule.nextRunAt) return "none";
  const when = formatWhen(schedule.nextRunAt, schedule.timeZone, now);
  return schedule.timeZone === viewerZone ? when : `${when} (${schedule.timeZone})`;
}
