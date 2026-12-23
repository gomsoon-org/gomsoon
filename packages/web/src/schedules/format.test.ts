import { describe, expect, it } from "vitest";
import {
  describeCron,
  formatDuration,
  formatWhen,
  nextRunText,
  previewRuns,
  scheduleBadge,
} from "./format";

const MELBOURNE = "Australia/Melbourne";

describe("describing a cron expression", () => {
  it.each([
    ["0 9 * * *", "Every day at 09:00"],
    ["0 9,12,15,18 * * *", "Every day at 09:00, 12:00, 15:00, 18:00"],
    ["0 9 * * 1-5", "Weekdays at 09:00"],
    ["0 9 * * 1", "Every Monday at 09:00"],
    ["30 7 * * 2,5", "Tue and Fri at 07:30"],
    ["30 8 * * 0,6", "Sat and Sun at 08:30"],
    ["0 9 1 * *", "Day 1 of the month at 09:00"],
    ["0 9 1,15 * *", "Days 1 and 15 of the month at 09:00"],
    ["15 6 27,30 12 *", "27 and 30 Dec at 06:15"],
    ["0 * * * *", "Every hour"],
    ["15 * * * *", "Every hour at :15"],
    ["*/15 * * * *", "Every 15 minutes"],
    ["0 * * * 1-5", "Every hour, Weekdays"],
    // With both fields given, either one is enough, so these run daily.
    ["0 9 1-31 * 1", "Every day at 09:00"],
    ["0 9 1 * 0-6", "Every day at 09:00"],
    // A star keeps both fields in force: only Mondays.
    ["0 9 */1 * 1", "Every Monday at 09:00"],
  ])("reads %s as %s", (cron, words) => {
    expect(describeCron(cron)).toBe(words);
  });

  it.each([
    // Day and weekday together mean either one, which no short phrase says without misleading.
    "0 9 1 * 1",
    "0 9 * 12 *",
    "*/5 9 * * *",
    "0,30 9-17 * * *",
    // Runs at :00 and :45, which is not every 45 minutes.
    "*/45 * * * *",
    "not a cron",
  ])("leaves %s as it is", (cron) => {
    expect(describeCron(cron)).toBe(cron);
  });
});

describe("schedule times", () => {
  // 25 December 2026, 00:30 in Melbourne, which is still the 24th in UTC.
  const now = new Date("2026-12-24T13:30:00Z");

  it("reads a moment in the schedule's zone, by day", () => {
    const at = (iso: string) => formatWhen(iso, MELBOURNE, now);
    expect(at("2026-12-24T22:00:00Z")).toBe("Today 09:00");
    expect(at("2026-12-25T22:00:00Z")).toBe("Tomorrow 09:00");
    expect(at("2026-12-23T22:00:00Z")).toBe("Yesterday 09:00");
    expect(at("2026-12-27T23:00:00Z")).toBe("Mon 28 Dec 10:00");
    expect(at("2027-12-31T22:00:00Z")).toBe("Sat 1 Jan 2028 09:00");
  });

  it("says how long a run took, or has taken so far", () => {
    const start = "2026-12-24T09:00:00Z";
    expect(formatDuration(start, "2026-12-24T09:00:08Z", now)).toBe("8 s");
    expect(formatDuration(start, "2026-12-24T09:02:59Z", now)).toBe("2 min");
    expect(formatDuration(start, "2026-12-24T12:12:00Z", now)).toBe("3 h 12 min");
    expect(formatDuration(start, null, now)).toBe("4 h 30 min");
  });

  it("previews the next runs and stops at the end date", () => {
    const preview = previewRuns(
      { cron: "0 9 * * *", timeZone: MELBOURNE, endDate: "2026-12-26" },
      now,
    );
    expect(preview).toEqual({
      times: ["2026-12-24T22:00:00.000Z", "2026-12-25T22:00:00.000Z"],
    });
  });

  it("previews no more runs than the run limit leaves", () => {
    const input = { cron: "0 9 * * *", timeZone: MELBOURNE, endDate: null };
    expect(previewRuns({ ...input, runsLeft: 1 }, now)).toEqual({
      times: ["2026-12-24T22:00:00.000Z"],
    });
    expect(previewRuns({ ...input, runsLeft: 0 }, now)).toEqual({ times: [] });
  });

  it("says why a cron expression or a zone cannot be used", () => {
    const bad = previewRuns({ cron: "61 * * * *", timeZone: MELBOURNE, endDate: null }, now);
    expect(bad).toEqual({ error: "Invalid cron minute: 61" });
    const zone = previewRuns({ cron: "0 9 * * *", timeZone: "Nowhere/City", endDate: null }, now);
    expect(zone).toEqual({ error: "Unknown time zone: Nowhere/City" });
  });

  it("says when the next run comes, or why none does", () => {
    const base = {
      status: "active" as const,
      nextRunAt: "2026-12-24T22:00:00Z",
      runPending: false,
      timeZone: MELBOURNE,
    };
    expect(nextRunText(base, now, MELBOURNE)).toBe("Today 09:00");
    // Read from elsewhere, the time needs its zone beside it.
    expect(nextRunText(base, now, "Europe/Paris")).toBe("Today 09:00 (Australia/Melbourne)");
    expect(nextRunText({ ...base, runPending: true }, now)).toBe("after this run");
    expect(nextRunText({ ...base, status: "paused", nextRunAt: null }, now)).toBe(
      "none while paused",
    );
    expect(nextRunText({ ...base, status: "completed", nextRunAt: null }, now)).toBe(
      "none, ended",
    );
  });

  it("marks a schedule by what it is doing before what it is set to", () => {
    expect(scheduleBadge({ status: "paused", running: true })).toBe("Running");
    expect(scheduleBadge({ status: "paused", running: false })).toBe("Paused");
    expect(scheduleBadge({ status: "completed", running: false })).toBe("Ended");
    expect(scheduleBadge({ status: "active", running: false })).toBe("Active");
  });
});
