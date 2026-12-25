import { readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localDate } from "@gomsoon/protocol";
import { ScheduleService } from "./service.js";
import { createScheduleStore } from "./store.js";
import { createHarness, scheduleRequest, type Harness } from "./test-support.js";

const MELBOURNE = "Australia/Melbourne";

let harness: Harness;
beforeEach(async () => {
  harness = await createHarness();
});
afterEach(async () => {
  await harness.dispose();
});

const get = (id: string) => harness.service.get(id);

function local(iso: string, timeZone = MELBOURNE): string {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));
  return `${localDate(new Date(iso), timeZone)} ${time}`;
}

describe("creating and running", () => {
  it("runs a due schedule once, in a new chat, and archives it when asked to", async () => {
    const { id, nextRunAt } = await harness.service.create(scheduleRequest());
    expect(nextRunAt).toBe("2026-12-24T09:00:00.000Z");

    await harness.tickAt("2026-12-24T08:59:59Z");
    expect(harness.runner.prompts).toHaveLength(0);
    await harness.tickAt("2026-12-24T09:00:00Z");
    await harness.tickAt("2026-12-24T09:00:01Z");

    const schedule = get(id);
    expect(harness.runner.prompts.map((p) => p.prompt)).toEqual(["Check the build"]);
    expect(schedule.runs).toMatchObject([
      {
        trigger: "schedule",
        scheduledFor: "2026-12-24T09:00:00.000Z",
        startedAt: "2026-12-24T09:00:00.000Z",
        endedAt: "2026-12-24T09:00:00.000Z",
        status: "succeeded",
        sessionId: "chat-1",
        error: null,
      },
    ]);
    expect(schedule.nextRunAt).toBe("2026-12-25T09:00:00.000Z");
    expect(schedule.status).toBe("active");
    expect(harness.runner.archived).toEqual(["chat-1"]);
    expect(harness.finished.map((run) => run.status)).toEqual(["succeeded"]);
  });

  it("keeps the chat when archiving is off", async () => {
    await harness.service.create(scheduleRequest({ archiveOnFinish: false }));
    await harness.tickAt("2026-12-24T09:00:00Z");
    expect(harness.runner.archived).toEqual([]);
  });

  it("records why a run failed and keeps the schedule", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    harness.runner.chatError = "The folder is gone";
    await harness.tickAt("2026-12-24T09:00:00Z");
    expect(get(id).runs[0]).toMatchObject({
      status: "failed",
      error: "The folder is gone",
      sessionId: null,
    });
    expect(get(id).status).toBe("active");
  });

  it.each([
    [{ cron: "0 9 * *" }, /five fields/],
    [{ timeZone: "Mars/Olympus" }, /time zone/],
    [{ cron: "0 0 30 2 *" }, /never run/],
    [{ endDate: "2026-12-23" }, /never run/],
    [{ prompt: "  " }, /prompt/],
    [{ endDate: "2026-02-30" }, /does not exist/],
  ])("refuses %o", async (overrides, message) => {
    await expect(harness.service.create(scheduleRequest(overrides))).rejects.toThrow(message);
    expect(harness.service.list()).toEqual([]);
  });

  it("keeps schedules in private files", async () => {
    await harness.service.create(scheduleRequest());
    const [file] = await readdir(harness.dir);
    expect((await stat(path.join(harness.dir, file!))).mode & 0o777).toBe(0o600);
  });

  it("skips a damaged file and still runs the others", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    await writeFile(path.join(harness.dir, "sch-00000000.json"), "{ not json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await harness.restart();
    expect(harness.service.list().map((s) => s.id)).toEqual([id]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("lists schedules with a short prompt and the latest run", async () => {
    await harness.service.create(scheduleRequest({ prompt: "x".repeat(5000) }));
    await harness.tickAt("2026-12-24T09:00:00Z");
    const [summary] = harness.service.list();
    expect(summary!.prompt.length).toBeLessThanOrEqual(300);
    expect(summary!.lastRun?.status).toBe("succeeded");
    expect(summary!.running).toBe(false);
    expect(summary).not.toHaveProperty("runs");
  });
});

describe("access modes", () => {
  it("does not widen a run that was already started", async () => {
    const { id } = await harness.service.create(scheduleRequest({ mode: "ask" }));
    const modes: string[] = [];
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    harness.runner.createChat = async (schedule) => {
      modes.push(schedule.mode);
      await opened;
      return "chat-1";
    };
    harness.runner.runPrompt = async (_sessionId, schedule) => {
      modes.push(schedule.mode);
      return { status: "succeeded", error: null };
    };
    await harness.service.runOnce(id);
    await harness.service.update(id, { mode: "auto" });
    open();
    await harness.service.settled();
    expect(modes).toEqual(["ask", "ask"]);
    expect(harness.service.get(id).mode).toBe("auto");
  });

  it("keeps full access for Codex and gives other providers their auto mode", async () => {
    const codex = await harness.service.create(scheduleRequest({ provider: "codex", mode: "full" }));
    expect(codex.mode).toBe("full");
    expect(get(codex.id).mode).toBe("full");

    const claude = await harness.service.create(scheduleRequest({ provider: "claude", mode: "full" }));
    expect(claude.mode).toBe("auto");

    const asked: string[] = [];
    const moved = await harness.service.update(codex.id, { provider: "claude" }, (mode) =>
      asked.push(mode),
    );
    expect(moved.mode).toBe("auto");
    expect(asked).toEqual(["auto"]);
    // Back on Codex it stays in auto until someone picks full access again.
    expect((await harness.service.update(codex.id, { provider: "codex" })).mode).toBe("auto");
  });
});

// Acceptance: a schedule runs at the right local time across a daylight saving change.
describe("daylight saving", () => {
  it("runs at 09:00 local on both sides of the start of summer time", async () => {
    harness.setNow("2026-10-02T00:00:00Z");
    const { id } = await harness.service.create(scheduleRequest({ timeZone: MELBOURNE }));
    await harness.runUntil("2026-10-05T00:00:00Z", 15);
    expect(get(id).runs.map((run) => local(run.startedAt))).toEqual([
      "2026-10-03 09:00",
      "2026-10-04 09:00",
      "2026-10-05 09:00",
    ]);
  });

  it("runs once on the day its time does not exist", async () => {
    harness.setNow("2026-10-02T00:00:00Z");
    const { id } = await harness.service.create(
      scheduleRequest({ cron: "30 2 * * *", timeZone: MELBOURNE }),
    );
    await harness.runUntil("2026-10-05T00:00:00Z");
    expect(get(id).runs.map((run) => local(run.startedAt))).toEqual([
      "2026-10-03 02:30",
      "2026-10-04 03:00",
      "2026-10-05 02:30",
    ]);
  });

  it("runs once on the day its time comes twice", async () => {
    harness.setNow("2027-04-02T00:00:00Z");
    const { id } = await harness.service.create(
      scheduleRequest({ cron: "30 2 * * *", timeZone: MELBOURNE }),
    );
    await harness.runUntil("2027-04-05T00:00:00Z");
    expect(get(id).runs.map((run) => local(run.startedAt))).toEqual([
      "2027-04-03 02:30",
      "2027-04-04 02:30",
      "2027-04-05 02:30",
    ]);
  });
});

// Acceptance: a daemon restart does not run the same slot twice.
describe("restarts", () => {
  it("does not run a slot again after a restart", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    await harness.tickAt("2026-12-24T09:00:00Z");
    await harness.restart();
    await harness.tickAt("2026-12-24T09:00:00Z");
    expect(get(id).runs).toHaveLength(1);
  });

  it("does not repeat a run whose daemon died before the chat started", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    harness.runner.mode = "hang";
    harness.setNow("2026-12-24T09:00:00Z");
    await harness.service.tick();
    expect(get(id).runs).toMatchObject([{ status: "running", sessionId: null }]);

    harness.runner.mode = "succeed";
    await harness.restart();
    await harness.tickAt("2026-12-24T09:00:05Z");

    expect(harness.runner.prompts).toHaveLength(0);
    expect(get(id).runs).toMatchObject([{ status: "failed", error: /stopped/ }]);
    expect(get(id).nextRunAt).toBe("2026-12-25T09:00:00.000Z");
  });

  it("closes the chat of a run the daemon died during", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    harness.runner.mode = "hold";
    harness.setNow("2026-12-24T09:00:00Z");
    await harness.service.tick();
    await vi.waitFor(() => expect(harness.runner.prompts).toHaveLength(1));

    await harness.restart();
    await harness.tickAt("2026-12-24T09:00:05Z");

    expect(harness.runner.prompts).toHaveLength(1);
    expect(get(id).runs).toMatchObject([{ status: "failed", sessionId: "chat-1" }]);
    expect(harness.runner.archived).toEqual(["chat-1"]);
    // Whoever reports run results hears of this one too.
    expect(harness.finished).toMatchObject([{ status: "failed", error: /stopped/ }]);
  });

  it("leaves out the times that passed while the daemon was off", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    harness.setNow("2026-12-27T12:00:00Z");
    await harness.restart();
    await harness.tickAt("2026-12-27T12:00:01Z");
    expect(get(id).runs).toEqual([]);
    expect(get(id).nextRunAt).toBe("2026-12-28T09:00:00.000Z");
  });

  it("ends a paused schedule whose last allowed run the daemon died during", async () => {
    const { id } = await harness.service.create(scheduleRequest({ maxRuns: 1 }));
    await harness.service.pause(id);
    harness.runner.mode = "hold";
    await harness.service.runOnce(id);
    await harness.restart();
    expect(get(id).status).toBe("completed");
  });

  it("does not write the outcome of a run once closed", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    harness.runner.mode = "hold";
    harness.setNow("2026-12-24T09:00:00Z");
    await harness.service.tick();
    await vi.waitFor(() => expect(harness.runner.prompts).toHaveLength(1));
    await harness.service.close();
    harness.runner.finish("chat-1", { status: "failed", error: "cancelled by shutdown" });
    await harness.service.settled();
    expect(get(id).runs[0]!.status).toBe("running");
  });
});

// Acceptance: a run missed while the Mac was asleep starts once after it wakes.
describe("sleep", () => {
  it("starts one run for all the times it slept through", async () => {
    const { id } = await harness.service.create(
      scheduleRequest({ cron: "0 9,12,15,18 * * *", timeZone: MELBOURNE }),
    );
    harness.setNow("2026-12-24T00:00:00Z");
    await harness.tickAt("2026-12-27T01:30:00Z"); // awake again on 27 December, 12:30 local
    await harness.tickAt("2026-12-27T01:30:01Z");

    expect(get(id).runs).toHaveLength(1);
    expect(local(get(id).nextRunAt!)).toBe("2026-12-27 15:00");
  });

  it("still starts a run that was due before the end date", async () => {
    const { id } = await harness.service.create(scheduleRequest({ endDate: "2026-12-24" }));
    await harness.tickAt("2026-12-26T00:00:00Z");
    expect(get(id).runs).toMatchObject([{ scheduledFor: "2026-12-24T09:00:00.000Z" }]);
    expect(get(id).status).toBe("completed");
  });
});

// Acceptance: a paused schedule can still be started with run once.
describe("pause, resume and run once", () => {
  it("runs a paused schedule once and leaves it paused", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    await harness.service.pause(id);
    expect(get(id)).toMatchObject({ status: "paused", nextRunAt: null });

    await harness.tickAt("2026-12-24T09:00:00Z");
    expect(harness.runner.prompts).toHaveLength(0);

    await harness.service.runOnce(id);
    await harness.service.settled();
    expect(get(id)).toMatchObject({ status: "paused", nextRunAt: null });
    expect(get(id).runs).toMatchObject([{ trigger: "manual", status: "succeeded" }]);
  });

  it("does not move the next run", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    await harness.service.runOnce(id);
    expect(get(id).nextRunAt).toBe("2026-12-24T09:00:00.000Z");
  });

  it("returns before the run ends", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    harness.runner.mode = "hold";
    const schedule = await harness.service.runOnce(id);
    expect(schedule.runs).toMatchObject([{ status: "running" }]);
    expect(harness.service.list()[0]!.running).toBe(true);
  });

  it("starts from now when resumed", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    await harness.service.pause(id);
    harness.setNow("2026-12-26T10:00:00Z");
    await harness.service.resume(id);
    expect(get(id)).toMatchObject({ status: "active", nextRunAt: "2026-12-27T09:00:00.000Z" });
  });

  it("does not repeat a slot when the clock is set back", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    await harness.tickAt("2026-12-24T09:00:00Z");
    await harness.service.pause(id);
    harness.setNow("2026-12-24T08:00:00Z");
    await harness.service.resume(id);
    await harness.tickAt("2026-12-24T09:00:00Z");
    expect(get(id).runs).toHaveLength(1);
  });

  it("saves other changes while the last allowed run is going", async () => {
    const { id } = await harness.service.create(scheduleRequest({ maxRuns: 1 }));
    harness.runner.mode = "hold";
    await harness.service.runOnce(id);
    const saved = await harness.service.update(id, { name: "Renamed", maxRuns: 1 });
    expect(saved).toMatchObject({ name: "Renamed", maxRuns: 1, runCount: 1 });
    await expect(harness.service.update(id, { maxRuns: 2 })).resolves.toMatchObject({ maxRuns: 2 });
    await expect(harness.service.update(id, { maxRuns: 1 })).rejects.toThrow(/already ran/);
    harness.runner.finish("chat-1");
    await harness.service.settled();
  });

  it("drops the old effort when only an Antigravity model changes", async () => {
    const { id } = await harness.service.create(
      scheduleRequest({ provider: "antigravity", model: "flash", reasoningEffort: "high" }),
    );
    await expect(harness.service.update(id, { name: "Same model" })).resolves.toMatchObject({
      reasoningEffort: "high",
    });
    await expect(harness.service.update(id, { model: "flash-low" })).resolves.toMatchObject({
      reasoningEffort: null,
    });
  });

  it("holds an agent's change to its mode, also when the schedule loosens before it applies", async () => {
    const { id } = await harness.service.create(scheduleRequest({ mode: "ask" }));
    await harness.service.pause(id);
    const notAuto = (mode: string) => {
      if (mode === "auto") throw new Error("too loose");
    };
    const loosened = harness.service.update(id, { mode: "auto" });
    const late = [
      harness.service.update(id, { prompt: "something else" }, notAuto),
      harness.service.resume(id, notAuto),
      harness.service.runOnce(id, notAuto),
    ];
    await loosened;
    for (const change of late) await expect(change).rejects.toThrow("too loose");
    expect(get(id)).toMatchObject({ prompt: "Check the build", status: "paused", runs: [] });
  });

  it("refuses to change a schedule that has ended", async () => {
    const { id } = await harness.service.create(scheduleRequest({ maxRuns: 1 }));
    await harness.service.runOnce(id);
    await harness.service.settled();
    await expect(harness.service.update(id, { maxRuns: 5 })).rejects.toThrow(/completed/);
    expect(get(id)).toMatchObject({ status: "completed", maxRuns: 1 });
  });

  it("starts no run now whose folder or provider cannot be used", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    harness.targetError = "Folder not found";
    await expect(harness.service.runOnce(id)).rejects.toThrow("Folder not found");
    expect(get(id)).toMatchObject({ runCount: 0, runs: [] });
  });

  it("keeps a time that just came due when the limit changes before the next look", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    harness.setNow("2026-12-24T09:00:00.500Z");
    await harness.service.update(id, { maxRuns: 5 });
    await harness.tickAt("2026-12-24T09:00:01Z");
    expect(harness.runner.prompts).toHaveLength(1);
    expect(get(id)).toMatchObject({ runPending: false, nextRunAt: "2026-12-25T09:00:00.000Z" });
  });

  it("starts no second run of one schedule while one is going", async () => {
    const { id } = await harness.service.create(scheduleRequest({ cron: "*/5 * * * *" }));
    harness.runner.mode = "hold";
    harness.setNow("2026-12-24T00:05:00Z");
    await harness.service.tick();
    harness.setNow("2026-12-24T00:10:00Z");
    await harness.service.tick();
    await expect(harness.service.runOnce(id)).rejects.toThrow(/already running/);
    expect(get(id).runs).toHaveLength(1);

    harness.runner.finish("chat-1");
    await harness.service.settled();
    harness.runner.mode = "succeed";
    await harness.tickAt("2026-12-24T00:10:01Z");
    expect(get(id).runs).toHaveLength(2);
  });

  it("starts one run for the times that came due during a run, once it ends", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    harness.runner.mode = "hold";
    harness.setNow("2026-12-24T08:59:00Z");
    await harness.service.runOnce(id);
    await vi.waitFor(() => expect(harness.runner.prompts).toHaveLength(1));
    // Three 09:00 slots pass while that run waits, for example for a quota reset.
    for (const day of ["24", "25", "26"]) {
      harness.setNow(`2026-12-${day}T09:00:00Z`);
      await harness.service.tick();
    }
    expect(get(id).runs).toHaveLength(1);

    harness.runner.finish("chat-1");
    await harness.service.settled();
    harness.runner.mode = "succeed";
    await harness.tickAt("2026-12-26T12:00:00Z");
    await harness.tickAt("2026-12-26T12:00:01Z");

    expect(get(id).runs).toMatchObject([
      { trigger: "manual" },
      { trigger: "schedule", scheduledFor: "2026-12-24T09:00:00.000Z" },
    ]);
    expect(get(id).nextRunAt).toBe("2026-12-27T09:00:00.000Z");
  });
});

// A time that came due behind a run is still owed, whatever happens to that run.
describe("a time waiting behind a run", () => {
  /** A run started at 08:59 is still going when 09:00 comes. */
  const waiting = async (overrides = {}) => {
    const { id } = await harness.service.create(scheduleRequest(overrides));
    harness.runner.mode = "hold";
    harness.setNow("2026-12-24T08:59:00Z");
    await harness.service.runOnce(id);
    await vi.waitFor(() => expect(harness.runner.prompts).toHaveLength(1));
    harness.setNow("2026-12-24T09:00:00Z");
    await harness.service.tick();
    return id;
  };
  const scheduled = (id: string) =>
    get(id)
      .runs.filter((run) => run.trigger === "schedule")
      .map((run) => run.scheduledFor);

  it("is run after a restart", async () => {
    const id = await waiting();
    harness.runner.mode = "succeed";
    harness.setNow("2026-12-24T09:05:00Z");
    await harness.restart();
    await harness.tickAt("2026-12-24T09:05:01Z");
    expect(scheduled(id)).toEqual(["2026-12-24T09:00:00.000Z"]);
  });

  it.each([{ maxRuns: 5 }, { endDate: "2026-12-24" }])("is kept by an edit of %o", async (edit) => {
    const id = await waiting();
    await harness.service.update(id, edit);
    harness.runner.mode = "succeed";
    harness.runner.finish("chat-1");
    await harness.service.settled();
    await harness.tickAt("2026-12-24T09:00:05Z");
    expect(scheduled(id)).toEqual(["2026-12-24T09:00:00.000Z"]);
  });

  it("is kept by an edit made before the scheduler has seen it", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    harness.runner.mode = "hold";
    harness.setNow("2026-12-24T08:59:00Z");
    await harness.service.runOnce(id);
    await vi.waitFor(() => expect(harness.runner.prompts).toHaveLength(1));
    harness.setNow("2026-12-24T09:00:00.500Z");
    await harness.service.update(id, { maxRuns: 5 });
    harness.runner.mode = "succeed";
    harness.runner.finish("chat-1");
    await harness.service.settled();
    await harness.tickAt("2026-12-24T09:00:05Z");
    expect(scheduled(id)).toEqual(["2026-12-24T09:00:00.000Z"]);
  });

  it.each(["cron", "pause"])("is dropped by a change of %s", async (change) => {
    const id = await waiting();
    if (change === "cron") await harness.service.update(id, { cron: "0 12 * * *" });
    else {
      await harness.service.pause(id);
      await harness.service.resume(id);
    }
    expect(get(id).runPending).toBe(false);
    harness.runner.finish("chat-1");
    await harness.service.settled();
    await harness.tickAt("2026-12-24T09:00:05Z");
    expect(scheduled(id)).toEqual([]);
  });
});

describe("reporting run results", () => {
  const interrupted = async () => {
    const { id } = await harness.service.create(scheduleRequest());
    harness.runner.mode = "hold";
    await harness.service.runOnce(id);
    await vi.waitFor(() => expect(harness.runner.prompts).toHaveLength(1));
    return id;
  };

  it("keeps the scheduler going when the listener throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await interrupted();
    harness.failReport = true;
    await harness.restart();
    harness.runner.mode = "succeed";
    await harness.tickAt("2026-12-24T09:00:00Z");
    expect(harness.runner.prompts).toHaveLength(2);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it("keeps the scheduler going when an interrupted chat cannot be settled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await interrupted();
    harness.runner.interrupted = async () => {
      throw new Error("ENOSPC: no space left on device");
    };
    await harness.restart();
    harness.runner.mode = "succeed";
    await harness.tickAt("2026-12-24T09:00:00Z");
    expect(harness.runner.prompts).toHaveLength(2);
    expect(harness.finished.map((run) => run.status)).toEqual(["failed", "succeeded"]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("reports each interrupted run once when closed while reading them", async () => {
    harness.runner.mode = "hold";
    for (const prompt of ["first", "second"]) {
      const { id } = await harness.service.create(scheduleRequest({ prompt }));
      await harness.service.runOnce(id);
    }
    harness.service.abandon();
    const files = createScheduleStore(harness.dir);
    const reported: string[] = [];
    const closing: ScheduleService = new ScheduleService({
      // The close arrives while the first of them is being saved.
      store: {
        ...files,
        save: (schedule) => {
          closing.abandon();
          return files.save(schedule);
        },
      },
      runner: harness.runner,
      onRunFinished: (_schedule, run) => reported.push(run.id),
    });
    await closing.load();
    await harness.restart();
    const all = [...reported, ...harness.finished.map((run) => run.id)];
    expect(all).toHaveLength(2);
    expect(new Set(all).size).toBe(2);
  });

  it("saves an end that could not be written, so it is reported only once", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const id = await interrupted();
    harness.failSave = () => true;
    harness.runner.finish("chat-1");
    await harness.service.settled();
    harness.failSave = null;
    await harness.tickAt("2026-12-24T00:00:01Z");
    await harness.restart();
    expect(get(id).runs[0]!.status).toBe("succeeded");
    expect(harness.finished.map((run) => run.status)).toEqual(["succeeded"]);
    error.mockRestore();
  });
});

describe("when saving fails", () => {
  it("still ends the run, so later runs are not blocked", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { id } = await harness.service.create(scheduleRequest());
    harness.runner.mode = "hold";
    harness.setNow("2026-12-24T09:00:00Z");
    await harness.service.tick();
    await vi.waitFor(() => expect(harness.runner.prompts).toHaveLength(1));
    harness.failSave = () => true;
    harness.runner.finish("chat-1");
    await harness.service.settled();
    expect(get(id).runs[0]!.status).toBe("succeeded");
    expect(harness.finished).toHaveLength(1);
    expect(error).toHaveBeenCalled();

    harness.failSave = null;
    harness.runner.mode = "succeed";
    await harness.tickAt("2026-12-25T09:00:00Z");
    expect(harness.runner.prompts).toHaveLength(2);
    error.mockRestore();
  });

  it("goes on with the other schedules, and retries the one it could not claim", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const first = await harness.service.create(scheduleRequest({ prompt: "first" }));
    harness.setNow("2026-12-24T00:00:01Z");
    await harness.service.create(scheduleRequest({ prompt: "second" }));
    harness.failSave = (schedule) => schedule.id === first.id;
    await harness.tickAt("2026-12-24T09:00:00Z");
    expect(harness.runner.prompts.map((p) => p.prompt)).toEqual(["second"]);
    expect(get(first.id).runs).toEqual([]);

    harness.failSave = null;
    await harness.tickAt("2026-12-24T09:00:01Z");
    expect(harness.runner.prompts.map((p) => p.prompt)).toEqual(["second", "first"]);
    error.mockRestore();
  });

  it("starts even when one schedule cannot be settled", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const good = await harness.service.create(scheduleRequest());
    // Readable, but its time zone means nothing to this computer.
    const broken = { ...get(good.id), id: "sch-00000000", timeZone: "Nope/Nope" };
    await writeFile(path.join(harness.dir, `${broken.id}.json`), JSON.stringify(broken));
    harness.setNow("2026-12-24T10:00:00Z");
    await harness.restart();
    expect(harness.service.list().map((s) => s.id)).toEqual([good.id]);
    expect(get(good.id).nextRunAt).toBe("2026-12-25T09:00:00.000Z");
    error.mockRestore();
    warn.mockRestore();
  });
});

describe("limits", () => {
  it("runs on two dates and then ends", async () => {
    harness.setNow("2026-12-01T00:00:00Z");
    const { id } = await harness.service.create(
      scheduleRequest({
        cron: "15 6 27,30 12 *",
        timeZone: MELBOURNE,
        maxRuns: 2,
        endDate: "2026-12-30",
      }),
    );
    await harness.tickAt("2026-12-26T19:15:00Z");
    expect(get(id).status).toBe("active");
    await harness.tickAt("2026-12-29T19:15:00Z");
    expect(get(id)).toMatchObject({ status: "completed", nextRunAt: null, runCount: 2 });
    await expect(harness.service.runOnce(id)).rejects.toThrow(/completed/);
    await expect(harness.service.pause(id)).rejects.toThrow(/completed/);
    await expect(harness.service.resume(id)).rejects.toThrow(/completed/);
  });

  it("includes the whole end date in the schedule's time zone", async () => {
    harness.setNow("2026-12-28T00:00:00Z");
    const { id } = await harness.service.create(
      scheduleRequest({ cron: "0 23 * * *", timeZone: MELBOURNE, endDate: "2026-12-29" }),
    );
    await harness.runUntil("2026-12-31T00:00:00Z", 60);
    expect(get(id).runs.map((run) => local(run.scheduledFor))).toEqual([
      "2026-12-28 23:00",
      "2026-12-29 23:00",
    ]);
    expect(get(id).status).toBe("completed");
  });

  it("counts run once toward the run limit", async () => {
    const { id } = await harness.service.create(scheduleRequest({ maxRuns: 1 }));
    await harness.service.runOnce(id);
    await harness.service.settled();
    expect(get(id)).toMatchObject({ status: "completed", nextRunAt: null });
  });

  it("ends a paused schedule whose limit run once uses up", async () => {
    const { id } = await harness.service.create(scheduleRequest({ maxRuns: 1 }));
    await harness.service.pause(id);
    await harness.service.runOnce(id);
    await harness.service.settled();
    expect(get(id).status).toBe("completed");
  });

  it("refuses a limit that the runs so far have already passed", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    await harness.service.runOnce(id);
    await harness.service.settled();
    await harness.service.runOnce(id);
    await harness.service.settled();
    await harness.service.pause(id);
    await expect(harness.service.update(id, { maxRuns: 1 })).rejects.toThrow(/already ran 2/);
    expect(get(id).maxRuns).toBeNull();
  });

  it("stays running until the last run ends", async () => {
    const { id } = await harness.service.create(scheduleRequest({ maxRuns: 1 }));
    harness.runner.mode = "hold";
    harness.setNow("2026-12-24T09:00:00Z");
    await harness.service.tick();
    expect(get(id)).toMatchObject({ status: "active", nextRunAt: null });
    await vi.waitFor(() => expect(harness.runner.prompts).toHaveLength(1));
    harness.runner.finish("chat-1");
    await harness.service.settled();
    expect(get(id).status).toBe("completed");
  });
});

describe("editing and deleting", () => {
  it("moves the next run when the timing changes, and not otherwise", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    await harness.service.update(id, { prompt: "Check the tests" });
    expect(get(id)).toMatchObject({
      prompt: "Check the tests",
      nextRunAt: "2026-12-24T09:00:00.000Z",
    });
    await harness.service.update(id, { cron: "0 7 * * *" });
    expect(get(id).nextRunAt).toBe("2026-12-24T07:00:00.000Z");
  });

  it("refuses a change that would leave no run, and keeps the old settings", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    await expect(harness.service.update(id, { endDate: "2026-12-01" })).rejects.toThrow(
      /never run/,
    );
    await expect(harness.service.update(id, { timeZone: "Nope/Nope" })).rejects.toThrow(
      /time zone/,
    );
    expect(get(id)).toMatchObject({ endDate: null, timeZone: "UTC" });
  });

  it("does not answer from a list it is still filling after a failed read", async () => {
    harness.runner.mode = "hold";
    const { id } = await harness.service.create(scheduleRequest());
    await harness.service.runOnce(id);
    await vi.waitFor(() => expect(harness.runner.prompts).toHaveLength(1));
    harness.service.abandon();

    const files = createScheduleStore(harness.dir);
    let readable = false;
    const meanwhile: unknown[] = [];
    const service = new ScheduleService({
      runner: harness.runner,
      now: harness.now,
      store: {
        ...files,
        load: async () => {
          if (!readable) throw new Error("EACCES");
          return files.load();
        },
        // The run the first daemon left behind is settled, and saved, while the list fills.
        save: async (schedule) => {
          meanwhile.push(listed());
          await files.save(schedule);
        },
      },
    });
    const listed = () => {
      try {
        return service.list().map((schedule) => schedule.id);
      } catch (error) {
        return (error as Error).message;
      }
    };
    await expect(service.load()).rejects.toThrow("EACCES");
    readable = true;
    await service.tick();

    expect(meanwhile).toEqual(["Unable to load schedules"]);
    expect(listed()).toEqual([id]);
    await service.close();
  });

  it("refuses changes once it is closing, instead of dropping them", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    await harness.service.close();
    for (const change of [
      () => harness.service.create(scheduleRequest()),
      () => harness.service.update(id, { prompt: "Other" }),
      () => harness.service.pause(id),
      () => harness.service.resume(id),
      () => harness.service.runOnce(id),
      () => harness.service.delete(id),
    ]) {
      await expect(change()).rejects.toThrow(/shutting down/);
    }
    expect(get(id).prompt).toBe("Check the build");
  });

  it("drops the old provider's model and effort when the provider changes", async () => {
    const { id } = await harness.service.create(
      scheduleRequest({ model: "claude-haiku-5-5", reasoningEffort: "low" }),
    );
    await harness.service.update(id, { provider: "claude", prompt: "Same provider" });
    expect(get(id)).toMatchObject({ model: "claude-haiku-5-5", reasoningEffort: "low" });
    await harness.service.update(id, { provider: "codex" });
    expect(get(id)).toMatchObject({ model: null, reasoningEffort: null });
  });

  it("forgets a deleted schedule, even with a run going", async () => {
    const { id } = await harness.service.create(scheduleRequest());
    harness.runner.mode = "hold";
    await harness.service.runOnce(id);
    await vi.waitFor(() => expect(harness.runner.prompts).toHaveLength(1));
    await harness.service.delete(id);
    harness.runner.finish("chat-1");
    await harness.service.settled();
    expect(harness.service.list()).toEqual([]);
    expect(await readdir(harness.dir)).toEqual([]);
    expect(() => get(id)).toThrow(/not found/i);
  });
});
