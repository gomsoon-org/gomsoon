import type { UsageWindow } from "@gomsoon/protocol";
import { isRecord } from "../providers/launch-config.js";

export type Reading = Omit<UsageWindow, "history" | "runsOutAt" | "observedAt">;

function row(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function percent(value: unknown, max = 100): value is number {
  return typeof value === "number" && value >= 0 && value <= max;
}

function reset(value: unknown): number | null {
  const ms = typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isSafeInteger(ms) && ms > 0 && ms < 8.64e15 ? ms : null;
}

function label(minutes: number | null) {
  switch (minutes) {
    case 300:
      return "5 hours";
    case 1440:
      return "Daily";
    case 10080:
      return "Weekly";
    case null:
      return "Quota";
    default:
      return minutes % 60 ? `${minutes} min` : `${minutes / 60} hours`;
  }
}

export function codexLimits(raw: unknown): Reading[] {
  const r = row(raw);
  const limits = new Map<string, Reading>();
  for (const item of [r.rateLimits, ...Object.values(row(r.rateLimitsByLimitId))]) {
    const pool = row(item);
    const scope = typeof pool.limitId === "string" ? pool.limitId : "codex";
    if (!/^[\w.-]{1,80}$/.test(scope)) continue;
    for (const slot of ["primary", "secondary"]) {
      const w = row(pool[slot]);
      if (!percent(w.usedPercent)) continue;
      const duration = w.windowDurationMins;
      const minutes =
        typeof duration === "number" && Number.isSafeInteger(duration) && duration > 0 ? duration : null;
      const id = scope + ":" + (minutes ?? slot);
      limits.set(id, {
        id,
        label: (scope === "codex" ? "" : scope + " · ") + label(minutes),
        periodMinutes: minutes,
        remaining: 100 - w.usedPercent,
        resetsAt: reset(w.resetsAt),
      });
    }
  }
  return [...limits.values()];
}

export function claudeLimits(raw: unknown): Reading[] {
  const info = row(raw);
  const unified = row(info.unifiedWindows ?? info.unified_windows);
  const limits: Reading[] = [];
  for (const id of ["five_hour", "seven_day"]) {
    const w = row(unified[id] ?? ((info.rateLimitType ?? info.rate_limit_type) === id ? info : null));
    if (!percent(w.utilization, 1)) continue;
    const periodMinutes = id === "five_hour" ? 300 : 10080;
    limits.push({
      id,
      label: label(periodMinutes),
      periodMinutes,
      remaining: Math.round((1 - w.utilization) * 10000) / 100,
      resetsAt: reset(w.resetsAt ?? w.resets_at),
    });
  }
  return limits;
}

export function agyLimits(raw: unknown): Reading[] {
  const groups = row(row(row(raw).command).data).groups;
  const limits: Reading[] = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    const buckets = row(group).buckets;
    for (const item of Array.isArray(buckets) ? buckets : []) {
      const { id, remaining_fraction: remaining, window, reset_time } = row(item);
      if (typeof id !== "string" || !/^[\w.-]{1,80}$/.test(id) || !percent(remaining, 1)) continue;
      const periodMinutes = window === "weekly" ? 10080 : window === "5h" ? 300 : null;
      const pool = id.startsWith("3p-") ? "Claude / GPT" : id.startsWith("gemini-") ? "Gemini" : id;
      limits.push({
        id,
        label: pool + " · " + label(periodMinutes),
        periodMinutes,
        remaining: Math.round(remaining * 10000) / 100,
        resetsAt: reset(reset_time),
      });
    }
  }
  return limits;
}

// The interactive CLI prints local dates. Do not infer a zone from an ambiguous abbreviation.
function localReset(text: string, now: number): number | null {
  const match =
    /Resets\s+(?:(\w{3,9})\s+(\d{1,2})(?:,\s*(\d{4}))?\s+at\s+)?(\d{1,2})(?::(\d\d))?\s*(am|pm)\b/i.exec(
      text,
    );
  if (!match) return null;
  const [, month, day, year, hour, minutes, half] = match;
  const d = new Date(now);
  if (month) {
    const index = "jan feb mar apr may jun jul aug sep oct nov dec"
      .split(" ")
      .indexOf(month.slice(0, 3).toLowerCase());
    if (index < 0) return null;
    d.setFullYear(year ? Number(year) : d.getFullYear(), index, Number(day));
  }
  d.setHours((Number(hour) % 12) + (half!.toLowerCase() === "pm" ? 12 : 0), Number(minutes ?? 0), 0, 0);
  if (d.getTime() < now && !month) d.setDate(d.getDate() + 1);
  if (d.getTime() < now && month && !year) d.setFullYear(d.getFullYear() + 1);
  return d.getTime();
}

export function terminalLimits(provider: "claude" | "gemini", screen: string, now: number): Reading[] {
  const text = screen
    .replace(/\x1b\][^\x07]*?\x07/g, "")
    .replace(/\x1b\[[0-9;?<>:]*[a-zA-Z]/g, " ")
    .replace(/\s+/g, " ");
  const rows = new Map<string, Reading>();
  if (provider === "claude") {
    for (const m of text.matchAll(
      /Current (session|week)(?: \(([\w .-]+)\))?((?:(?!Current |Extra usage|Usage credits).){1,240})/gi,
    )) {
      const used = /(\d+(?:\.\d+)?)% used/i.exec(m[3]!)?.[1];
      if (!used || !percent(Number(used))) continue;
      const weekly = m[1]!.toLowerCase() === "week";
      const scope = m[2] && m[2].toLowerCase() !== "all models" ? m[2] : "";
      const id = (weekly ? "seven_day" : "five_hour") + (scope ? ":" + scope : "");
      const periodMinutes = weekly ? 10080 : 300;
      rows.set(id, {
        id,
        label: (scope ? scope + " · " : "") + label(periodMinutes),
        periodMinutes,
        remaining: 100 - Number(used),
        resetsAt: localReset(m[3]!, now),
      });
    }
  } else {
    // Gemini's /model panel displays used percentages, including grouped tiers.
    const panel = text.split(/Model usage/i).at(1);
    for (const m of panel?.matchAll(
      /\b(Flash Lite|Flash|Pro|gemini-[\w.-]+)\s+[^\d%]{0,180}(\d+(?:\.\d+)?)%\s*(?:Resets:\s*((?:\d+[hmsd]\s*)+))?/gi,
    ) ?? []) {
      if (!percent(Number(m[2]))) continue;
      const id = m[1]!;
      let seconds = 0;
      for (const t of m[3]?.matchAll(/(\d+)([hmsd])/g) ?? []) {
        const units: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 };
        seconds += Number(t[1]) * units[t[2]!]!;
      }
      const resetsAt =
        seconds > 0 && seconds < 365 * 86400 ? Math.round((now + seconds * 1000) / 60000) * 60000 : null;
      rows.set(id, { id, label: id, periodMinutes: null, remaining: 100 - Number(m[2]), resetsAt });
    }
  }
  return [...rows.values()];
}
