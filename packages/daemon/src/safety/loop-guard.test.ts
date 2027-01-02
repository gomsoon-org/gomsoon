import { describe, expect, it } from "vitest";
import { computeToolFailureFingerprint, LoopGuardTracker } from "./loop-guard.js";

describe("computeToolFailureFingerprint", () => {
  it("normalizes volatile timestamps, PIDs, UUIDs, and ANSI escapes while separating distinct commands", () => {
    const fp1 = computeToolFailureFingerprint({
      name: "Bash",
      kind: "command",
      summary: "npm test",
      input: '{"command":"npm test"}',
      output: "\u001b[31m2027-01-03T00:10:01.123Z pid=4123 req=550e8400-e29b-41d4-a716-446655440000 ECONNREFUSED 127.0.0.1:5432\u001b[0m",
    });
    const fp2 = computeToolFailureFingerprint({
      name: "Bash",
      kind: "command",
      summary: "npm test",
      input: '{"command":"npm test"}',
      output: "2027-01-03T00:10:09.999Z pid=9981 req=11111111-2222-3333-4444-555555555555 ECONNREFUSED 127.0.0.1:5432",
    });
    const fpDifferentCmd = computeToolFailureFingerprint({
      name: "Bash",
      kind: "command",
      summary: "npm run lint",
      input: '{"command":"npm run lint"}',
      output: "ECONNREFUSED 127.0.0.1:5432",
    });

    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fpDifferentCmd);
  });
});

describe("LoopGuardTracker", () => {
  it("triggers at exactly N consecutive identical failures and deduplicates repeated updates for the same tool call ID", () => {
    const tracker = new LoopGuardTracker();
    const cfg = { enabled: true, maxConsecutiveFailures: 3 };

    // Running state ignored
    expect(
      tracker.observe(
        { id: "c1", name: "Bash", kind: "command", status: "running", summary: "npm test", input: "npm test" },
        cfg,
      ),
    ).toBeNull();

    // First failure
    expect(
      tracker.observe(
        { id: "c1", name: "Bash", kind: "command", status: "error", summary: "npm test", input: "npm test", output: "exit 1" },
        cfg,
      ),
    ).toBeNull();
    // Duplicate upsert for same call ID c1 must NOT increment count
    expect(
      tracker.observe(
        { id: "c1", name: "Bash", kind: "command", status: "error", summary: "npm test", input: "npm test", output: "exit 1" },
        cfg,
      ),
    ).toBeNull();
    expect(tracker.count).toBe(1);

    // Second failure
    expect(
      tracker.observe(
        { id: "c2", name: "Bash", kind: "command", status: "error", summary: "npm test", input: "npm test", output: "exit 1" },
        cfg,
      ),
    ).toBeNull();
    expect(tracker.count).toBe(2);

    // Third identical failure triggers pause
    const triggered = tracker.observe(
      { id: "c3", name: "Bash", kind: "command", status: "error", summary: "npm test", input: "npm test", output: "exit 1" },
      cfg,
    );
    expect(triggered).not.toBeNull();
    expect(triggered).toMatchObject({
      toolName: "Bash",
      consecutiveFailures: 3,
      threshold: 3,
    });
  });

  it("resets consecutive count on tool success, different failure, or explicit reset", () => {
    const tracker = new LoopGuardTracker();
    const cfg = { enabled: true, maxConsecutiveFailures: 3 };

    tracker.observe({ id: "c1", name: "Bash", status: "error", summary: "npm test", input: "npm test", output: "fail A" }, cfg);
    tracker.observe({ id: "c2", name: "Bash", status: "error", summary: "npm test", input: "npm test", output: "fail A" }, cfg);
    expect(tracker.count).toBe(2);

    // Success resets to 0
    tracker.observe({ id: "c3", name: "Bash", status: "done", summary: "npm test", input: "npm test", output: "ok" }, cfg);
    expect(tracker.count).toBe(0);

    // Different failure resets streak to 1
    tracker.observe({ id: "c4", name: "Bash", status: "error", summary: "npm test", input: "npm test", output: "fail A" }, cfg);
    tracker.observe({ id: "c5", name: "Bash", status: "error", summary: "npm test", input: "npm test", output: "fail A" }, cfg);
    tracker.observe({ id: "c6", name: "Bash", status: "error", summary: "npm build", input: "npm build", output: "fail B" }, cfg);
    expect(tracker.count).toBe(1);

    tracker.reset();
    expect(tracker.count).toBe(0);
  });

  it("never triggers when disabled", () => {
    const tracker = new LoopGuardTracker();
    const cfg = { enabled: false, maxConsecutiveFailures: 2 };
    for (let i = 1; i <= 5; i++) {
      expect(
        tracker.observe(
          { id: `c${i}`, name: "Bash", status: "error", summary: "npm test", input: "npm test", output: "err" },
          cfg,
        ),
      ).toBeNull();
    }
  });
});
