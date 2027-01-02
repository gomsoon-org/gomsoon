import { afterEach, describe, expect, it } from "vitest";
import { handleScheduleApi } from "./routes.js";
import { createHarness, scheduleRequest, type Harness } from "./test-support.js";
import { scheduleTools, type ScheduleToolDeps } from "./tools.js";

const open: Harness[] = [];
async function harness(start = "2027-01-02T06:00:00Z", options?: { memory?: boolean }) {
  const created = await createHarness(start, options);
  open.push(created);
  return created;
}

afterEach(async () => {
  while (open.length) await open.pop()!.dispose();
});

describe("one-shot schedules", () => {
  it("creates via after, fires once at target time, and completes cleanly", async () => {
    const h = await harness("2027-01-02T06:00:00Z");
    const created = await h.service.create({
      prompt: "Check PR #333 CI",
      cwd: "/Users/dev/project",
      provider: "claude",
      timeZone: "Australia/Melbourne",
      after: "30m",
    });

    expect(created.kind).toBe("once");
    expect(created.cron).toBeNull();
    expect(created.runAt).toBe("2027-01-02T06:30:00.000Z");
    expect(created.nextRunAt).toBe("2027-01-02T06:30:00.000Z");
    expect(created.maxRuns).toBe(1);
    expect(created.status).toBe("active");

    await h.tickAt("2027-01-02T06:29:59Z");
    expect(h.runner.prompts).toHaveLength(0);

    await h.tickAt("2027-01-02T06:30:00Z");
    await h.service.settled();
    expect(h.runner.prompts).toHaveLength(1);

    const after = h.service.get(created.id);
    expect(after.status).toBe("completed");
    expect(after.nextRunAt).toBeNull();
    expect(after.runCount).toBe(1);

    // Subsequent ticks never fire again.
    await h.tickAt("2027-01-02T07:00:00Z");
    await h.service.settled();
    expect(h.runner.prompts).toHaveLength(1);
  });

  it("creates via at with local wall-clock time and timezone, and rejects past times", async () => {
    const h = await harness("2027-01-02T06:00:00Z");
    // 2027-01-02T17:30 in Australia/Melbourne (UTC+11) == 2027-01-02T06:30:00Z
    const created = await h.service.create({
      prompt: "Evening check",
      cwd: "/Users/dev/project",
      provider: "claude",
      timeZone: "Australia/Melbourne",
      at: "2027-01-02T17:30",
    });
    expect(created.runAt).toBe("2027-01-02T06:30:00.000Z");

    await expect(
      h.service.create({
        prompt: "Too late",
        cwd: "/Users/dev/project",
        provider: "claude",
        timeZone: "UTC",
        at: "2027-01-02T05:59:00Z",
      }),
    ).rejects.toThrow(/future/i);
  });

  it("survives daemon restarts before firing and fires on schedule", async () => {
    const h = await harness("2027-01-02T06:00:00Z");
    const created = await h.service.create({
      prompt: "After restart",
      cwd: "/Users/dev/project",
      provider: "claude",
      timeZone: "UTC",
      after: "2h",
    });

    h.setNow("2027-01-02T07:00:00Z");
    await h.restart();

    const reloaded = h.service.get(created.id);
    expect(reloaded.kind).toBe("once");
    expect(reloaded.status).toBe("active");
    expect(reloaded.nextRunAt).toBe("2027-01-02T08:00:00.000Z");

    await h.tickAt("2027-01-02T08:00:00Z");
    await h.service.settled();
    expect(h.runner.prompts).toHaveLength(1);
    expect(h.service.get(created.id).status).toBe("completed");
  });

  it("transitions to completed if target time passed while daemon was stopped", async () => {
    const h = await harness("2027-01-02T06:00:00Z");
    const created = await h.service.create({
      prompt: "Missed while down",
      cwd: "/Users/dev/project",
      provider: "claude",
      timeZone: "UTC",
      after: "30m",
    });

    h.setNow("2027-01-02T07:00:00Z");
    await h.restart();

    const reloaded = h.service.get(created.id);
    expect(reloaded.status).toBe("completed");
    expect(reloaded.nextRunAt).toBeNull();
    expect(reloaded.runCount).toBe(0);
    expect(h.runner.prompts).toHaveLength(0);
  });

  it("consumes the one-shot when Run now is triggered before the scheduled time", async () => {
    const h = await harness("2027-01-02T06:00:00Z");
    const created = await h.service.create({
      prompt: "Manual early run",
      cwd: "/Users/dev/project",
      provider: "claude",
      timeZone: "UTC",
      after: "2h",
    });

    h.setNow("2027-01-02T06:15:00Z");
    await h.service.runOnce(created.id);
    await h.service.settled();

    const after = h.service.get(created.id);
    expect(after.status).toBe("completed");
    expect(after.nextRunAt).toBeNull();
    expect(after.runCount).toBe(1);

    await h.tickAt("2027-01-02T08:00:00Z");
    await h.service.settled();
    expect(h.runner.prompts).toHaveLength(1);
  });

  it("pauses and resumes cleanly before or after target time", async () => {
    const h = await harness("2027-01-02T06:00:00Z");
    const created = await h.service.create({
      prompt: "Pausable reminder",
      cwd: "/Users/dev/project",
      provider: "claude",
      timeZone: "UTC",
      after: "1h",
    });

    await h.service.pause(created.id);
    expect(h.service.get(created.id).status).toBe("paused");
    expect(h.service.get(created.id).nextRunAt).toBeNull();

    // Resumed before target time restores nextRunAt.
    h.setNow("2027-01-02T06:30:00Z");
    const resumed = await h.service.resume(created.id);
    expect(resumed.status).toBe("active");
    expect(resumed.nextRunAt).toBe("2027-01-02T07:00:00.000Z");

    // Paused past target time completes on resume.
    await h.service.pause(created.id);
    h.setNow("2027-01-02T07:10:00Z");
    const expired = await h.service.resume(created.id);
    expect(expired.status).toBe("completed");
    expect(expired.nextRunAt).toBeNull();
  });

  it("cancels an active or paused schedule, persists canceled state, and rejects further mutations", async () => {
    const h = await harness("2027-01-02T06:00:00Z");
    const created = await h.service.create({
      prompt: "Cancel me",
      cwd: "/Users/dev/project",
      provider: "claude",
      timeZone: "UTC",
      after: "1h",
    });

    const canceled = await h.service.cancel(created.id);
    expect(canceled.status).toBe("canceled");
    expect(canceled.nextRunAt).toBeNull();

    await h.restart();
    expect(h.service.get(created.id).status).toBe("canceled");

    await h.tickAt("2027-01-02T07:00:00Z");
    await h.service.settled();
    expect(h.runner.prompts).toHaveLength(0);

    await expect(h.service.pause(created.id)).rejects.toThrow(/canceled/i);
    await expect(h.service.resume(created.id)).rejects.toThrow(/canceled/i);
    await expect(h.service.runOnce(created.id)).rejects.toThrow(/canceled/i);
    await expect(h.service.cancel(created.id)).rejects.toThrow(/canceled/i);
    await expect(h.service.update(created.id, { after: "30m" })).rejects.toThrow(/canceled/i);
  });

  it("switches between cron and one-shot via update, resetting maxRuns and handling prior runs", async () => {
    const h = await harness("2027-01-02T06:00:00Z");
    const created = await h.service.create(scheduleRequest({ cron: "0 9 * * *" }));
    expect(created.kind).toBe("cron");

    // Run once as cron so runCount === 1, then convert to one-shot.
    await h.service.runOnce(created.id);
    await h.service.settled();
    const asOnce = await h.service.update(created.id, { after: "45m" });
    expect(asOnce.kind).toBe("once");
    expect(asOnce.cron).toBeNull();
    expect(asOnce.runAt).toBe("2027-01-02T06:45:00.000Z");
    expect(asOnce.maxRuns).toBe(2);

    // Converting back to cron without specifying maxRuns clears the one-shot limit.
    const backToCron = await h.service.update(created.id, { cron: "0 10 * * *" });
    expect(backToCron.kind).toBe("cron");
    expect(backToCron.cron).toBe("0 10 * * *");
    expect(backToCron.runAt).toBeNull();
    expect(backToCron.maxRuns).toBeNull();
  });

  it("exposes POST /api/schedules/:id/cancel and one-shot MCP tools", async () => {
    const h = await harness("2027-01-02T06:00:00Z", { memory: true });
    const tools = scheduleTools({
      service: h.service,
      chat: { peekSession: () => ({ provider: "claude", cwd: "/Users/dev/project" }) },
      workspaces: { getWorkspace: () => ({ cwd: "/Users/dev/project" }) },
    } as unknown as ScheduleToolDeps);
    const byName = (name: string) => tools.find((t) => t.name === name)!;
    const ctx = { callerSessionId: "chat-1", provider: "claude" as const, mode: "auto" as const };

    const createdResult = (await byName("create_schedule").handler(
      { prompt: "Check build", after: "30m", timeZone: "UTC" },
      ctx,
    )) as { schedule: { id: string; kind: string; runAt: string } };
    expect(createdResult.schedule.kind).toBe("once");
    expect(createdResult.schedule.runAt).toBe("2027-01-02T06:30:00.000Z");

    const cancelResp = await handleScheduleApi(
      h.service,
      "POST",
      `/api/schedules/${createdResult.schedule.id}/cancel`,
      async () => ({}),
    );
    expect(cancelResp?.status).toBe(200);
    expect((cancelResp?.body as { schedule: { status: string } }).schedule.status).toBe("canceled");
  });
});
