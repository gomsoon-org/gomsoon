import { describe, expect, it } from "vitest";
import {
  CreateScheduleRequestSchema,
  parseDurationMs,
  resolveOneShotAt,
  ScheduleSchema,
  UpdateScheduleRequestSchema,
} from "./index.js";

describe("parseDurationMs", () => {
  it("parses single and compound relative durations", () => {
    expect(parseDurationMs("30m")).toBe(30 * 60_000);
    expect(parseDurationMs("2h")).toBe(2 * 3_600_000);
    expect(parseDurationMs("1h30m")).toBe(90 * 60_000);
    expect(parseDurationMs("1h 30m 15s")).toBe(5_415_000);
    expect(parseDurationMs("2d")).toBe(2 * 86_400_000);
    expect(parseDurationMs("90s")).toBe(90_000);
  });

  it("rejects empty, zero, negative, duplicate, unknown, or overly long durations", () => {
    for (const bad of ["", "0m", "-5m", "abc", "10w", "1h2h", "366d", "30"]) {
      expect(() => parseDurationMs(bad)).toThrow();
    }
  });
});

describe("resolveOneShotAt", () => {
  it("resolves explicit offset ISO timestamps", () => {
    expect(resolveOneShotAt("2027-01-05T09:00:00Z", "UTC").toISOString()).toBe(
      "2027-01-05T09:00:00.000Z",
    );
    expect(resolveOneShotAt("2027-01-05T20:00:00+11:00", "Australia/Melbourne").toISOString()).toBe(
      "2027-01-05T09:00:00.000Z",
    );
  });

  it("resolves local ISO wall-clock timestamps in the given time zone", () => {
    // Australia/Melbourne is UTC+11 in January (AEDT).
    expect(resolveOneShotAt("2027-01-05T20:00", "Australia/Melbourne").toISOString()).toBe(
      "2027-01-05T09:00:00.000Z",
    );
    expect(resolveOneShotAt("2027-01-05T20:00:30", "Australia/Melbourne").toISOString()).toBe(
      "2027-01-05T09:00:30.000Z",
    );
  });

  it("rejects invalid dates and unknown time zones", () => {
    expect(() => resolveOneShotAt("2027-02-30T09:00:00Z", "UTC")).toThrow();
    expect(() => resolveOneShotAt("not-a-date", "UTC")).toThrow();
    expect(() => resolveOneShotAt("2027-01-05T09:00", "Mars/Olympus")).toThrow();
  });
});

describe("schedule schemas", () => {
  const base = {
    prompt: "Check CI",
    cwd: "/Users/dev/project",
    provider: "claude" as const,
    timeZone: "Australia/Melbourne",
  };

  it("accepts cron, at, or after exclusively on create", () => {
    expect(CreateScheduleRequestSchema.safeParse({ ...base, cron: "0 9 * * *" }).success).toBe(
      true,
    );
    expect(
      CreateScheduleRequestSchema.safeParse({ ...base, at: "2027-01-05T09:00:00Z" }).success,
    ).toBe(true);
    expect(CreateScheduleRequestSchema.safeParse({ ...base, after: "30m" }).success).toBe(true);

    expect(CreateScheduleRequestSchema.safeParse(base).success).toBe(false);
    expect(
      CreateScheduleRequestSchema.safeParse({
        ...base,
        cron: "0 9 * * *",
        after: "30m",
      }).success,
    ).toBe(false);
    expect(
      CreateScheduleRequestSchema.safeParse({
        ...base,
        at: "2027-01-05T09:00:00Z",
        after: "30m",
      }).success,
    ).toBe(false);
  });

  it("rejects recurring-only limits on one-shot creates", () => {
    expect(
      CreateScheduleRequestSchema.safeParse({ ...base, after: "30m", maxRuns: 2 }).success,
    ).toBe(false);
    expect(
      CreateScheduleRequestSchema.safeParse({ ...base, after: "30m", endDate: "2027-12-31" })
        .success,
    ).toBe(false);
  });

  it("rejects multiple timing specs on update", () => {
    expect(UpdateScheduleRequestSchema.safeParse({ after: "15m" }).success).toBe(true);
    expect(
      UpdateScheduleRequestSchema.safeParse({ cron: "0 9 * * *", after: "15m" }).success,
    ).toBe(false);
  });

  it("parses legacy recurring schedules without kind or runAt", () => {
    const legacy = {
      id: "sch-12345678abcd",
      name: null,
      prompt: "Daily check",
      cwd: "/Users/dev/project",
      provider: "claude",
      model: null,
      reasoningEffort: null,
      mode: "auto",
      cron: "0 9 * * *",
      timeZone: "UTC",
      maxRuns: null,
      endDate: null,
      archiveOnFinish: true,
      status: "active",
      nextRunAt: "2027-01-03T09:00:00.000Z",
      runPending: false,
      runCount: 0,
      createdAt: "2027-01-02T00:00:00.000Z",
      updatedAt: "2027-01-02T00:00:00.000Z",
      runs: [],
    };
    const parsed = ScheduleSchema.parse(legacy);
    expect(parsed.kind).toBe("cron");
    expect(parsed.runAt).toBeNull();
  });

  it("parses one-shot and canceled schedules", () => {
    const oneShot = ScheduleSchema.parse({
      id: "sch-abcdef123456",
      kind: "once",
      name: "Check PR",
      prompt: "Check CI",
      cwd: "/Users/dev/project",
      provider: "claude",
      model: null,
      reasoningEffort: null,
      mode: "auto",
      cron: null,
      runAt: "2027-01-02T07:00:00.000Z",
      timeZone: "Australia/Melbourne",
      maxRuns: 1,
      endDate: null,
      archiveOnFinish: true,
      status: "canceled",
      nextRunAt: null,
      runPending: false,
      runCount: 0,
      createdAt: "2027-01-02T06:00:00.000Z",
      updatedAt: "2027-01-02T06:05:00.000Z",
      runs: [],
    });
    expect(oneShot.kind).toBe("once");
    expect(oneShot.status).toBe("canceled");
  });
});
