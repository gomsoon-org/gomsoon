import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { buildProviderHandoff } from "../accounts/continuity.js";
import { ChatRuntimeManager } from "./chat-runtime.js";

const dirs: string[] = [];
const runtimes: ChatRuntimeManager[] = [];

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.dispose();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function createRuntime(homeDir: string, cwd: string, secret = "sk-secret-test-value-9999") {
  const runtime = await ChatRuntimeManager.create({
    homeDir,
    getConfig: () =>
      DaemonConfigSchema.parse({
        providerEnv: { claude: { ANTHROPIC_API_KEY: secret } },
      }),
    resolveWorkspace: (id) =>
      id === "ws-1"
        ? { id, name: "repo", cwd, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
        : null,
  });
  runtimes.push(runtime);
  return runtime;
}

describe("session goal persistence and provider switch retention", () => {
  it("persists goal, plan document, steps, and review state across daemon restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gomsoon-goal-"));
    dirs.push(dir);
    const homeDir = join(dir, "home");
    const cwd = join(dir, "repo");
    await mkdir(cwd);

    const runtime1 = await createRuntime(homeDir, cwd);
    const created = await runtime1.createSession({ workspaceId: "ws-1", provider: "claude" });
    expect(created.sessionGoal).toBeUndefined();

    const updated = await runtime1.updateSessionGoal(
      created.sessionId,
      {
        goal: "Ship persistent session goal bar",
        planDocument: "## Plan\n- Persist in daemon\n- Render goal bar",
        steps: [
          { content: "Add protocol schema", status: "completed" },
          { content: "Wire UI drawer", status: "in_progress" },
        ],
      },
      "agent",
    );
    expect(updated.sessionGoal?.goal).toBe("Ship persistent session goal bar");
    expect(updated.sessionGoal?.steps).toHaveLength(2);
    expect(updated.sessionGoal?.reviewStatus).toBe("pending");

    await runtime1.dispose();
    runtimes.pop();

    const runtime2 = await createRuntime(homeDir, cwd);
    const reloaded = await runtime2.getSession(created.sessionId);
    expect(reloaded?.sessionGoal?.goal).toBe("Ship persistent session goal bar");
    expect(reloaded?.sessionGoal?.planDocument).toContain("Persist in daemon");
    expect(reloaded?.sessionGoal?.steps).toEqual([
      { content: "Add protocol schema", status: "completed" },
      { content: "Wire UI drawer", status: "in_progress" },
    ]);
  });

  it("retains session goal across provider switches and clears cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gomsoon-goal-switch-"));
    dirs.push(dir);
    const homeDir = join(dir, "home");
    const cwd = join(dir, "repo");
    await mkdir(cwd);

    const runtime = await createRuntime(homeDir, cwd);
    const created = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });

    await runtime.updateSessionGoal(
      created.sessionId,
      {
        goal: "Refactor billing webhook handler",
        steps: [
          { content: "Inspect schema", status: "completed" },
          { content: "Add retry guard", status: "pending" },
        ],
      },
      "agent",
    );

    const revised = await runtime.updateSessionGoal(
      created.sessionId,
      { reviewStatus: "revision_requested", reviewNote: "Add tests before step 2" },
      "user",
    );
    expect(revised.sessionGoal?.reviewStatus).toBe("revision_requested");
    expect(revised.sessionGoal?.reviewNote).toBe("Add tests before step 2");

    // Agent updating the steps resets revision_requested back to pending
    const refreshed = await runtime.updateSessionGoal(
      created.sessionId,
      {
        steps: [
          { content: "Inspect schema", status: "completed" },
          { content: "Add integration tests", status: "in_progress" },
          { content: "Add retry guard", status: "pending" },
        ],
      },
      "agent",
    );
    expect(refreshed.sessionGoal?.reviewStatus).toBe("pending");
    expect(refreshed.sessionGoal?.reviewNote).toBeUndefined();

    // Summary projection keeps goal and steps lightweight without planDocument
    const summary = runtime.listSessionSummaries().find((s) => s.sessionId === created.sessionId);
    expect(summary?.sessionGoal?.goal).toBe("Refactor billing webhook handler");
    expect(summary?.sessionGoal?.steps).toHaveLength(3);
    expect(summary?.sessionGoal?.planDocument).toBeUndefined();

    // Clear removes sessionGoal completely
    const cleared = await runtime.updateSessionGoal(created.sessionId, { clear: true }, "user");
    expect(cleared.sessionGoal).toBeUndefined();
  });

  it("includes session goal, checklist progress, and redacted details in provider handoff", () => {
    const secret = "sk-top-secret-token-12345";
    const handoff = buildProviderHandoff({
      priorMessages: [
        {
          id: "u1",
          role: "user",
          text: "Start the migration",
          timestamp: "2027-01-02T07:00:00.000Z",
          streaming: false,
          toolCalls: [],
        },
      ],
      currentUserPrompt: "Continue from step 2",
      sessionGoal: {
        goal: `Migrate payments without leaking ${secret}`,
        planDocument: "1. Migrate DB\n2. Switch traffic",
        steps: [
          { content: "Migrate DB", status: "completed" },
          { content: "Switch traffic", status: "in_progress" },
        ],
        reviewStatus: "approved",
        reviewNote: "Looks good",
        updatedBy: "user",
        updatedAt: "2027-01-02T07:00:00.000Z",
      },
      secretValues: [secret],
    });

    expect(handoff).toContain("[Session goal & plan]");
    expect(handoff).toContain("Plan checklist (1/2 completed):");
    expect(handoff).toContain("- [x] Migrate DB");
    expect(handoff).toContain("- [>] Switch traffic");
    expect(handoff).toContain("Review status: approved — Looks good");
    expect(handoff).toContain("Plan details:");
    expect(handoff).not.toContain(secret);
  });
});
