/*
 * Randomized histories of tool executions (pending, running, done, error, duplicate upserts,
 * resets, threshold changes), verifying after every step:
 * - Loop guard triggers if and only if enabled and streak of unique consecutive identical errors >= threshold
 * - Duplicate updates for an already-finalized toolCall.id never advance the streak
 * - Any completed tool call or explicit reset drops streak to 0
 */
import { describe, expect, it } from "vitest";
import { LoopGuardTracker } from "./loop-guard.js";

function random(seed: number): () => number {
  let state = seed || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

describe("loop-guard property invariants", () => {
  it("matches the reference consecutive-failure state machine across 200 random histories", () => {
    const rng = random(3432027);
    const cmds = ["npm test", "npm build", "git status"];
    const errs = ["ECONNREFUSED", "SyntaxError", "ENOENT"];

    for (let trial = 0; trial < 200; trial++) {
      const tracker = new LoopGuardTracker();
      const threshold = 2 + Math.floor(rng() * 4);
      const enabled = rng() > 0.15;
      const cfg = { enabled, maxConsecutiveFailures: threshold };

      // Independent reference model
      let refStreak = 0;
      let refKey: string | null = null;
      const seenFinal = new Set<string>();
      const historyIds: Array<{ id: string; cmd: string; err: string }> = [];

      let nextId = 1;
      for (let step = 0; step < 30; step++) {
        const roll = rng();

        if (roll < 0.12) {
          tracker.reset();
          refStreak = 0;
          refKey = null;
          seenFinal.clear();
          expect(tracker.count).toBe(0);
          continue;
        }

        if (roll < 0.25 && historyIds.length > 0) {
          // Replay an already-finalized tool call update: must be a no-op
          const prev = historyIds[Math.floor(rng() * historyIds.length)]!;
          const pause = tracker.observe(
            { id: prev.id, name: "Bash", kind: "command", status: "error", summary: prev.cmd, input: prev.cmd, output: prev.err },
            cfg,
          );
          expect(pause).toBeNull();
          expect(tracker.count).toBe(refStreak);
          continue;
        }

        const id = `call-${nextId++}`;
        const cmd = cmds[Math.floor(rng() * cmds.length)]!;
        const err = errs[Math.floor(rng() * errs.length)]!;

        if (roll < 0.45) {
          // Running call: must not affect streak
          const pause = tracker.observe(
            { id, name: "Bash", kind: "command", status: "running", summary: cmd, input: cmd },
            cfg,
          );
          expect(pause).toBeNull();
          expect(tracker.count).toBe(refStreak);
          continue;
        }

        if (roll < 0.65) {
          // Success call: resets streak to 0
          const pause = tracker.observe(
            { id, name: "Bash", kind: "command", status: "done", summary: cmd, input: cmd, output: "ok" },
            cfg,
          );
          seenFinal.add(id);
          refStreak = 0;
          refKey = null;
          expect(pause).toBeNull();
          expect(tracker.count).toBe(0);
          continue;
        }

        // Failure call
        const pause = tracker.observe(
          { id, name: "Bash", kind: "command", status: "error", summary: cmd, input: cmd, output: err },
          cfg,
        );
        seenFinal.add(id);
        historyIds.push({ id, cmd, err });
        const key = `${cmd}|${err}`;
        if (refKey === key) refStreak += 1;
        else {
          refKey = key;
          refStreak = 1;
        }

        expect(tracker.count).toBe(refStreak);
        if (enabled && refStreak >= threshold) {
          expect(pause).not.toBeNull();
          expect(pause?.consecutiveFailures).toBe(refStreak);
        } else {
          expect(pause).toBeNull();
        }
      }
    }
  });
});
