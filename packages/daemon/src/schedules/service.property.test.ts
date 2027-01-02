/*
 * Random histories of ticks, clock jumps (also backwards), user actions, run endings and daemon
 * crashes, checked after every step: a slot never runs twice, a prompt is never sent twice or
 * without a record, one schedule never has two runs going, and the limit and the pause are kept.
 */
import { expect, it } from "vitest";
import type { Schedule } from "@gomsoon/protocol";
import { createHarness, scheduleRequest } from "./test-support.js";

function random(seed: number): () => number {
  let state = seed || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

const CRONS = ["*/20 * * * *", "0 * * * *", "30 2 * * *", "15,45 1-3 * * *"];
const ZONES = ["UTC", "Australia/Melbourne", "America/New_York"];

// 700 histories run full JSON+schema round-trips in memory, with a deterministic 35-seed sample on real disk.
it("keeps its rules through random histories", { timeout: 300_000 }, async () => {
  const totals = { scheduled: 0, manual: 0, crashed: 0, diskSeeds: 0 };
  for (let seed = 1; seed <= 700; seed += 1) {
    const next = random(seed * 2_654_435_761);
    const pick = <T>(items: T[]): T => items[Math.floor(next() * items.length)]!;
    const useDisk = seed % 20 === 0;
    if (useDisk) totals.diskSeeds += 1;
    // Around the two Melbourne changes and the New York spring change.
    const harness = await createHarness(
      pick(["2026-10-03T12:00:00Z", "2027-04-03T12:00:00Z", "2027-03-14T03:00:00Z"]),
      { memory: !useDisk },
    );
    const trail: string[] = [];
    try {
      const { id } = await harness.service.create(
        scheduleRequest({
          cron: pick(CRONS),
          timeZone: pick(ZONES),
          maxRuns: next() < 0.5 ? 1 + Math.floor(next() * 6) : null,
        }),
      );
      // Every run ever seen, so that history lost by a bug still counts.
      const slots = new Map<string, string>();
      for (let step = 0; step < 60; step += 1) {
        const before = harness.service.get(id);
        const action = pick([
          "tick",
          "tick",
          "tick",
          "tick",
          "due",
          "due",
          "due",
          "jumpBack",
          "pause",
          "resume",
          "runOnce",
          "finish",
          "finish",
          "crash",
          "retime",
          "mode",
        ]);
        trail.push(action);
        const ignore = (error: Error) => {
          if (!/completed|already|never run/.test(error.message)) throw error;
        };
        if (action === "tick") {
          harness.setNow(
            new Date(harness.now().getTime() + Math.floor(next() ** 3 * 8 * 3_600_000)).toISOString(),
          );
          await harness.service.tick();
        } else if (action === "due") {
          // Exactly on time, as a daemon that stays awake would be.
          if (before.nextRunAt) harness.setNow(before.nextRunAt);
          await harness.service.tick();
        } else if (action === "jumpBack") {
          // The clock is set back, and the next time is worked out again from there.
          harness.setNow(new Date(harness.now().getTime() - next() * 7_200_000).toISOString());
          await harness.service.pause(id).catch(ignore);
          await harness.service.resume(id).catch(ignore);
        } else if (action === "pause") await harness.service.pause(id).catch(ignore);
        else if (action === "resume") await harness.service.resume(id).catch(ignore);
        else if (action === "runOnce") await harness.service.runOnce(id).catch(ignore);
        else if (action === "retime") {
          await harness.service.update(id, { cron: pick(CRONS) }).catch(ignore);
        } else if (action === "mode") {
          harness.runner.mode = pick(["succeed", "hold", "hang"]);
        } else if (action === "finish") {
          const open = harness.runner.prompts.at(-1);
          const running = before.runs.find((run) => run.status === "running");
          if (open && running?.sessionId === open.sessionId && harness.runner.isOpen(open.sessionId)) {
            harness.runner.finish(open.sessionId);
          }
        } else {
          totals.crashed += 1;
          await harness.restart();
        }
        // Let started runs advance without ending held ones; vary microtask turns on memory seeds
        // so crashes and actions still interleave across claim, chat creation, prompt and finish.
        if (useDisk) {
          for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
        } else {
          const turns = Math.floor(next() * 21);
          for (let i = 0; i < turns; i += 1) await Promise.resolve();
        }

        const after: Schedule = harness.service.get(id);
        const note = `seed ${seed}: ${trail.slice(-8).join(" ")}`;
        const added = after.runs.filter((run) => !before.runs.some((old) => old.id === run.id));
        expect(added.length, note).toBeLessThanOrEqual(1);
        // A recorded run is never forgotten, crashes included.
        expect(
          before.runs.filter((old) => !after.runs.some((run) => run.id === old.id)),
          note,
        ).toEqual([]);
        for (const run of added) {
          if (run.trigger === "manual") {
            totals.manual += 1;
            expect(action, note).toBe("runOnce");
            continue;
          }
          totals.scheduled += 1;
          expect(before.status, note).toBe("active");
          expect(Date.parse(run.scheduledFor), note).toBeLessThanOrEqual(harness.now().getTime());
          expect(slots.get(run.scheduledFor), `${note}: ${run.scheduledFor}`).toBeUndefined();
          slots.set(run.scheduledFor, run.id);
        }
        expect(after.runs.filter((run) => run.status === "running").length, note).toBeLessThan(2);
        const sent = harness.runner.prompts.map((prompt) => prompt.runId);
        expect(new Set(sent).size, note).toBe(sent.length);
        // Nothing is ever sent that the schedule has no record of, crashes included.
        expect(
          sent.filter((runId) => !after.runs.some((run) => run.id === runId)),
          note,
        ).toEqual([]);
        expect(after.runCount, note).toBe(after.runs.length);
        if (after.maxRuns !== null) expect(after.runCount, note).toBeLessThanOrEqual(after.maxRuns);
        if (after.status !== "active") expect(after.nextRunAt, note).toBeNull();
        // Only a time that has come can be waiting behind a run.
        if (after.runPending) {
          expect(after.status, note).toBe("active");
          expect(Date.parse(after.nextRunAt!), note).toBeLessThanOrEqual(harness.now().getTime());
        }
      }
    } finally {
      await harness.dispose();
    }
  }
  // Without this the rules could hold only because nothing ran.
  expect(totals.scheduled).toBeGreaterThan(300);
  expect(totals.manual).toBeGreaterThan(100);
  expect(totals.crashed).toBeGreaterThan(300);
  expect(totals.diskSeeds).toBe(35);
});

const DURATIONS = ["15m", "30m", "2h", "1h30m"];

it("keeps one-shot and cancel invariants through random histories", { timeout: 120_000 }, async () => {
  const totals = { scheduled: 0, manual: 0, canceled: 0, crashed: 0, diskSeeds: 0 };
  for (let seed = 1; seed <= 200; seed += 1) {
    const next = random(seed * 1_597_334_677);
    const pick = <T>(items: T[]): T => items[Math.floor(next() * items.length)]!;
    const useDisk = seed % 20 === 0;
    if (useDisk) totals.diskSeeds += 1;
    const harness = await createHarness(
      pick(["2026-10-03T12:00:00Z", "2027-01-02T06:00:00Z", "2027-03-14T03:00:00Z"]),
      { memory: !useDisk },
    );
    const trail: string[] = [];
    try {
      const { id } = await harness.service.create({
        prompt: "One-shot check",
        cwd: "/Users/dev/project",
        provider: "claude",
        timeZone: pick(ZONES),
        after: pick(DURATIONS),
      });
      for (let step = 0; step < 30; step += 1) {
        const before = harness.service.get(id);
        const action = pick([
          "tick",
          "tick",
          "due",
          "due",
          "jumpBack",
          "pause",
          "resume",
          "runOnce",
          "cancel",
          "retime",
          "finish",
          "crash",
        ]);
        trail.push(action);
        const ignore = (error: Error) => {
          if (!/completed|canceled|already|never run|future/.test(error.message)) throw error;
        };
        if (action === "tick") {
          harness.setNow(
            new Date(harness.now().getTime() + Math.floor(next() ** 2 * 3 * 3_600_000)).toISOString(),
          );
          await harness.service.tick();
        } else if (action === "due") {
          if (before.nextRunAt) harness.setNow(before.nextRunAt);
          await harness.service.tick();
        } else if (action === "jumpBack") {
          harness.setNow(new Date(harness.now().getTime() - next() * 3_600_000).toISOString());
          await harness.service.tick();
        } else if (action === "pause") await harness.service.pause(id).catch(ignore);
        else if (action === "resume") await harness.service.resume(id).catch(ignore);
        else if (action === "runOnce") await harness.service.runOnce(id).catch(ignore);
        else if (action === "cancel") {
          const ok = await harness.service.cancel(id).then(
            () => true,
            (err) => {
              ignore(err as Error);
              return false;
            },
          );
          if (ok) totals.canceled += 1;
        } else if (action === "retime") {
          await harness.service.update(id, { after: pick(DURATIONS) }).catch(ignore);
        } else if (action === "finish") {
          const open = harness.runner.prompts.at(-1);
          const running = before.runs.find((run) => run.status === "running");
          if (open && running?.sessionId === open.sessionId && harness.runner.isOpen(open.sessionId)) {
            harness.runner.finish(open.sessionId);
          }
        } else {
          totals.crashed += 1;
          await harness.restart();
        }
        if (useDisk) {
          for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
        } else {
          for (let i = 0; i < 8; i += 1) await Promise.resolve();
        }
        const after = harness.service.get(id);
        const note = `one-shot seed ${seed}: ${trail.slice(-8).join(" ")}`;
        expect(after.kind, note).toBe("once");
        expect(after.runCount, note).toBeLessThanOrEqual(1);
        expect(after.runs.length, note).toBe(after.runCount);
        if (before.status === "canceled") {
          expect(after.status, note).toBe("canceled");
          expect(after.runs.length, note).toBe(before.runs.length);
        }
        const added = after.runs.filter((run) => !before.runs.some((old) => old.id === run.id));
        for (const run of added) {
          if (run.trigger === "manual") totals.manual += 1;
          else {
            totals.scheduled += 1;
            expect(before.status, note).toBe("active");
            expect(Date.parse(run.scheduledFor), note).toBeLessThanOrEqual(harness.now().getTime());
          }
        }
        if (after.status !== "active") expect(after.nextRunAt, note).toBeNull();
      }
    } finally {
      await harness.dispose();
    }
  }
  expect(totals.scheduled).toBeGreaterThan(20);
  expect(totals.manual).toBeGreaterThan(10);
  expect(totals.canceled).toBeGreaterThan(20);
  expect(totals.crashed).toBeGreaterThan(50);
  expect(totals.diskSeeds).toBe(10);
});
