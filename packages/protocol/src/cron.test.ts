import { describe, expect, it } from "vitest";
import { localDate, nextRunAfter, parseCron, validateTimeZone } from "./cron.js";

const MELBOURNE = "Australia/Melbourne";

/** The next `count` runs after `after`, as UTC strings. */
function runs(cron: string, timeZone: string, after: string, count = 1): string[] {
  const parsed = parseCron(cron);
  const out: string[] = [];
  let at = new Date(after);
  for (let i = 0; i < count; i += 1) {
    const next = nextRunAfter(parsed, timeZone, at);
    if (!next) break;
    out.push(next.toISOString());
    at = next;
  }
  return out;
}

describe("cron expressions", () => {
  it("runs at the given minute in the given time zone", () => {
    expect(runs("0 9 * * *", MELBOURNE, "2026-12-24T00:00:00Z")).toEqual([
      "2026-12-24T22:00:00.000Z", // 25 December 09:00 AEDT
    ]);
  });

  it("is strictly after the given time", () => {
    expect(runs("0 9 * * *", "UTC", "2026-12-24T09:00:00.000Z")).toEqual([
      "2026-12-25T09:00:00.000Z",
    ]);
    expect(runs("0 9 * * *", "UTC", "2026-12-24T08:59:59.999Z")).toEqual([
      "2026-12-24T09:00:00.000Z",
    ]);
  });

  it("supports lists of hours, weekdays, days of the month and two dates", () => {
    expect(runs("0 9,12,15,18 * * *", "UTC", "2026-12-24T09:00:00Z", 4)).toEqual([
      "2026-12-24T12:00:00.000Z",
      "2026-12-24T15:00:00.000Z",
      "2026-12-24T18:00:00.000Z",
      "2026-12-25T09:00:00.000Z",
    ]);
    // Tuesday and Friday
    expect(runs("30 7 * * 2,5", "UTC", "2026-12-24T11:00:00Z", 2)).toEqual([
      "2026-12-25T07:30:00.000Z",
      "2026-12-29T07:30:00.000Z",
    ]);
    expect(runs("0 9 1 * *", "UTC", "2026-12-24T00:00:00Z", 2)).toEqual([
      "2027-01-01T09:00:00.000Z",
      "2027-02-01T09:00:00.000Z",
    ]);
    expect(runs("15 6 27,30 12 *", "UTC", "2026-12-28T00:00:00Z", 2)).toEqual([
      "2026-12-30T06:15:00.000Z",
      "2027-12-27T06:15:00.000Z",
    ]);
  });

  it("supports steps and ranges", () => {
    expect(runs("*/20 9-10 * * *", "UTC", "2026-12-24T09:40:00Z", 3)).toEqual([
      "2026-12-24T10:00:00.000Z",
      "2026-12-24T10:20:00.000Z",
      "2026-12-24T10:40:00.000Z",
    ]);
  });

  it("matches either the day of the month or the weekday when both are restricted", () => {
    expect(runs("0 0 1 * 1", "UTC", "2026-12-28T00:00:00Z", 2)).toEqual([
      "2027-01-01T00:00:00.000Z",
      "2027-01-04T00:00:00.000Z",
    ]);
  });

  it("treats 7 as Sunday", () => {
    expect(runs("0 0 * * 7", "UTC", "2026-12-24T00:00:00Z")).toEqual(["2026-12-27T00:00:00.000Z"]);
  });

  it("returns null for a date that never comes", () => {
    expect(nextRunAfter(parseCron("0 0 30 2 *"), "UTC", new Date("2026-12-24T00:00:00Z"))).toBeNull();
  });

  it("finds a leap day years ahead", () => {
    expect(runs("0 0 29 2 *", "UTC", "2026-12-24T00:00:00Z")).toEqual(["2028-02-29T00:00:00.000Z"]);
  });

  it.each([
    "0 9 * *",
    "0 9 * * * *",
    "60 9 * * *",
    "0 24 * * *",
    "0 0 0 * *",
    "0 0 * 13 *",
    "0 0 * * 8",
    "a * * * *",
    "5-1 * * * *",
    "*/0 * * * *",
    "5/2 * * * *",
    "1,,2 * * * *",
  ])("rejects '%s'", (expression) => {
    expect(() => parseCron(expression)).toThrow(/cron/i);
  });

  it("rejects a time zone that does not exist", () => {
    expect(() => validateTimeZone("Mars/Olympus")).toThrow(/time zone/i);
    expect(() => validateTimeZone(MELBOURNE)).not.toThrow();
  });
});

/*
 * Melbourne in 2026 and 2027: clocks go from 02:00 to 03:00 on 4 October 2026 (16:00Z on the 3rd)
 * and from 03:00 back to 02:00 on 4 April 2027 (16:00Z on the 3rd).
 */
describe("daylight saving", () => {
  it("keeps the local time on both sides of a change", () => {
    expect(runs("0 9 * * *", MELBOURNE, "2026-10-02T00:00:00Z", 3)).toEqual([
      "2026-10-02T23:00:00.000Z", // 3 October 09:00 AEST
      "2026-10-03T22:00:00.000Z", // 4 October 09:00 AEDT
      "2026-10-04T22:00:00.000Z",
    ]);
  });

  it("runs a time that the clock skips once, right after the change", () => {
    expect(runs("30 2 * * *", MELBOURNE, "2026-10-02T17:00:00Z", 2)).toEqual([
      "2026-10-03T16:00:00.000Z", // 4 October 03:00 AEDT, 02:30 does not exist
      "2026-10-04T15:30:00.000Z", // 5 October 02:30 AEDT
    ]);
  });

  it("runs once when several of its times are skipped together", () => {
    expect(runs("15,45 2 * * *", MELBOURNE, "2026-10-03T15:00:00Z", 2)).toEqual([
      "2026-10-03T16:00:00.000Z",
      "2026-10-04T15:15:00.000Z",
    ]);
  });

  it("runs a time that comes twice only the first time", () => {
    expect(runs("30 2 * * *", MELBOURNE, "2027-04-03T00:00:00Z", 2)).toEqual([
      "2027-04-03T15:30:00.000Z", // 4 April 02:30 AEDT
      "2027-04-04T16:30:00.000Z", // 5 April 02:30 AEST
    ]);
  });

  it("does not run again between the two occurrences", () => {
    // 02:10 AEST, the second 02:10, is after the run at the first 02:30.
    expect(runs("30 2 * * *", MELBOURNE, "2027-04-03T16:10:00Z")).toEqual([
      "2027-04-04T16:30:00.000Z",
    ]);
  });

  it("follows real time when the hour or minute is a wildcard", () => {
    // Every half hour, across the repeated hour: nothing is left out.
    expect(runs("*/30 * * * *", MELBOURNE, "2027-04-03T14:45:00Z", 5)).toEqual([
      "2027-04-03T15:00:00.000Z",
      "2027-04-03T15:30:00.000Z",
      "2027-04-03T16:00:00.000Z",
      "2027-04-03T16:30:00.000Z",
      "2027-04-03T17:00:00.000Z",
    ]);
    // Across the skipped hour: no extra run is made up.
    expect(runs("*/30 * * * *", MELBOURNE, "2026-10-03T15:15:00Z", 3)).toEqual([
      "2026-10-03T15:30:00.000Z",
      "2026-10-03T16:00:00.000Z",
      "2026-10-03T16:30:00.000Z",
    ]);
  });

  it("gives the local date of an instant", () => {
    expect(localDate(new Date("2026-12-24T13:00:00Z"), MELBOURNE)).toBe("2026-12-25");
    expect(localDate(new Date("2026-12-24T12:59:00Z"), MELBOURNE)).toBe("2026-12-24");
  });
});
