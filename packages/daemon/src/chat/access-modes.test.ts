import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonConfigSchema, SendTurnRequestSchema, type SendTurnRequest } from "@gomsoon/protocol";
import { ChatRuntimeManager, type ChatRuntimeEvent } from "./chat-runtime.js";

const codexHome = process.env["CODEX_HOME"];
const dirs: string[] = [];
const runtimes: ChatRuntimeManager[] = [];

afterEach(async () => {
  if (codexHome === undefined) delete process.env["CODEX_HOME"];
  else process.env["CODEX_HOME"] = codexHome;
  while (runtimes.length) await runtimes.pop()!.dispose();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

/** Writes down every request Gomsoon sends it, and finishes each turn on its own. */
const fakeCodex = (log: string, sandbox: object | null, reviewer: string | null, policy?: unknown) => `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const log = (entry) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + "\\n");
const say = (message) => console.log(JSON.stringify(message));
const args = process.argv.slice(2);
if (args.includes("exec")) {
  log({ method: "exec", params: args });
  process.stdin.resume();
  process.stdin.on("end", () => {
    say({ type: "thread.started", thread_id: "codex-thread-1" });
    say({ type: "turn.completed" });
    process.exit(0);
  });
} else {
  const done = () => {
    say({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
    process.exit(0);
  };
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      log({ method: msg.method, params: msg.params });
      return say({ id: msg.id, result: {} });
    }
    if (msg.method === "config/read") return say({ id: msg.id, result: { config: { model: "configured-model" } } });
    if (msg.method === "thread/start" || msg.method === "thread/resume") {
      log({ method: msg.method, params: msg.params });
      const model = msg.params.model ?? "configured-model";
      return say({ id: msg.id, result: { thread: { id: "codex-thread-1" }, model, serviceTier: msg.params.serviceTier, reasoningEffort: "max", sandbox: ${JSON.stringify(sandbox)}, approvalsReviewer: ${JSON.stringify(reviewer)}, ...(${policy === undefined ? "null" : JSON.stringify({ approvalPolicy: policy })}) } });
    }
    if (msg.method === "thread/compact/start") {
      if (process.argv.includes("--refuse-compact")) return say({ id: msg.id, error: { message: "refused" } });
      log({ method: msg.method, params: msg.params });
      say({ id: msg.id, result: {} });
      say({ method: "item/completed", params: { threadId: msg.params.threadId, item: { type: "contextCompaction" } } });
      return done();
    }
    if (msg.method === "turn/start") {
      log({ method: msg.method, params: msg.params });
      say({ id: msg.id, result: { turn: { id: "turn-1" } } });
      for (const threadId of [msg.params.threadId, "child"]) {
        say({ method: "thread/tokenUsage/updated", params: { threadId, turnId: "turn-1",
          tokenUsage: { modelContextWindow: 400000, last: { totalTokens: threadId === "child" ? 2 : 120100 } } } });
      }
      return done();
    }
  });
}
`;

interface Logged {
  method: string;
  params: Record<string, unknown> & string[];
}

async function setup(
  command: "app-server" | "exec" = "app-server",
  codexConfig = 'web_search = "live"\n',
  reportedSandbox: object | null = null,
  reportedReviewer: string | null = null,
  refuseCompact = false,
  reportedPolicy?: unknown,
) {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-modes-"));
  dirs.push(dir);
  const log = join(dir, "requests.ndjson");
  const cli = join(dir, "fake-codex.mjs");
  await writeFile(cli, fakeCodex(log, reportedSandbox, reportedReviewer, reportedPolicy), "utf8");
  // Never the developer's own Codex config.
  await writeFile(join(dir, "config.toml"), codexConfig, "utf8");
  process.env["CODEX_HOME"] = dir;
  await chmod(cli, 0o755);
  const events: ChatRuntimeEvent[] = [];
  const start = async () => {
    const runtime = await ChatRuntimeManager.create({
      homeDir: join(dir, "home"),
      supportsSpeed: async (provider, model, speed) => provider === "codex" && model === "sol" && speed === "priority",
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: {
            codex: { command: refuseCompact ? [cli, "--refuse-compact"] : command === "exec" ? [cli, "exec"] : cli },
            claude: { command: cli },
          },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id, name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
      onEvent: (event) => events.push(event),
    });
    runtimes.push(runtime);
    return runtime;
  };
  const logged = async (): Promise<Logged[]> =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Logged);
  const turn = async (
    runtime: ChatRuntimeManager,
    sessionId: string,
    request: Partial<SendTurnRequest> = {},
  ) => {
    await rm(log, { force: true });
    await runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "go", ...request }));
    await runtime.waitForIdle(sessionId);
    const entries = await logged();
    const find = (prefix: string) => entries.find((e) => e.method.startsWith(prefix))!;
    return { init: find("initialize"), thread: find("thread/"), turn: find("turn/start"), exec: find("exec") };
  };
  return { runtime: await start(), start, turn, events, dir };
}

const CLOSED = { network_access: false, writable_roots: [] };
const sandboxOverride = (params: Record<string, unknown>) =>
  (params["config"] as Record<string, unknown> | undefined)?.["sandbox_workspace_write"];

describe("Codex context controls", () => {
  it("retains the reading when the native compaction request fails", async () => {
    const { runtime, turn } = await setup("app-server", "", null, null, true);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex" });
    await turn(runtime, sessionId);
    const usage = (await runtime.getSession(sessionId))!.contextUsage!;
    await runtime.updateSettings(sessionId, { contextChange: { id: usage.id, value: "compact" } });
    await runtime.waitForIdle(sessionId);
    expect(await runtime.getSession(sessionId)).toMatchObject({ status: "error", contextUsage: usage });
  });

  it("ignores malformed optional preferences on startup", async () => {
    const { runtime, start, dir } = await setup();
    await runtime.dispose();
    await writeFile(join(dir, "home", "context-limits.json"), "{");
    expect(await start()).toBeDefined();
  });
  it("saves by model, ignores child usage, and compacts the original thread without a prompt", async () => {
    const { runtime, start, turn, dir } = await setup();
    const request = { workspaceId: "ws-1", provider: "codex" as const, model: "configured-model" };
    const { sessionId } = await runtime.createSession(request);
    await turn(runtime, sessionId);
    const usage = (await runtime.getSession(sessionId))!.contextUsage!;
    expect(usage).toMatchObject({ used: 120100, window: 400000 });
    const change = (value: number | "compact", id = usage.id) =>
      runtime.updateSettings(sessionId, { contextChange: { id, value } });
    await expect(change(100000)).rejects.toThrow();
    await expect(change(300000, "stale")).rejects.toThrow();
    await change(300000);
    const next = await turn(runtime, sessionId);
    expect(next.thread.params.config).toMatchObject({ model_auto_compact_token_limit: 300000 });
    const current = (await runtime.getSession(sessionId))!;
    await change("compact", current.contextUsage!.id);
    await runtime.waitForIdle(sessionId);
    expect(await readFile(join(dir, "requests.ndjson"), "utf8")).toContain("thread/compact/start");
    expect((await runtime.getSession(sessionId))!.contextUsage).toBeUndefined();
    await runtime.dispose();
    const reopened = await start();
    for (const model of [undefined, "configured-model", "different-model"]) {
      const other = await reopened.createSession({ ...request, model });
      const result = await turn(reopened, other.sessionId);
      expect((result.thread.params.config as Record<string, unknown>).model_auto_compact_token_limit)
        .toBe(!model || model === request.model ? 300000 : undefined);
    }
    expect(await readFile(join(dir, "config.toml"), "utf8")).not.toContain("compact");
  });
});

const ELICITATION_ONLY = {
  granular: {
    sandbox_approval: false,
    rules: false,
    skill_approval: false,
    request_permissions: false,
    mcp_elicitations: true,
  },
};

describe("Codex access modes", () => {
  it("resumes the same Codex thread without downloading its potentially oversized history", async () => {
    const { runtime, turn } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex" });
    const started = await turn(runtime, sessionId, { mode: "auto" });
    expect(started.thread.params).not.toHaveProperty("excludeTurns");
    const resumed = await turn(runtime, sessionId, { mode: "auto" });
    expect(resumed.thread).toMatchObject({
      method: "thread/resume",
      params: { threadId: "codex-thread-1", excludeTurns: true },
    });
    expect(runtime.peekSession(sessionId)).toMatchObject({ status: "idle", error: null });
  });

  it("opens the network and the whole disk in full access only, and closes them on the next turn", async () => {
    const { runtime, turn } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "auto" });

    const full = await turn(runtime, sessionId, { mode: "full" });
    expect(full.init.params).toMatchObject({ capabilities: { experimentalApi: true } });
    expect(full.thread.params).toMatchObject({
      sandbox: "danger-full-access",
      approvalPolicy: ELICITATION_ONLY,
      approvalsReviewer: "user",
    });
    expect(sandboxOverride(full.thread.params)).toBeUndefined();

    // The same conversation, back inside the workspace.
    const auto = await turn(runtime, sessionId, { mode: "auto" });
    expect(auto.thread.method).toBe("thread/resume");
    expect(auto.thread.params).toMatchObject({
      threadId: "codex-thread-1",
      sandbox: "workspace-write",
      approvalPolicy: ELICITATION_ONLY,
      approvalsReviewer: "user",
    });
    expect(sandboxOverride(auto.thread.params)).toEqual(CLOSED);

    const ask = await turn(runtime, sessionId, { mode: "ask" });
    expect(ask.thread.params).toMatchObject({ sandbox: "workspace-write", approvalPolicy: "untrusted" });
    expect(sandboxOverride(ask.thread.params)).toEqual(CLOSED);

    const plan = await turn(runtime, sessionId, { mode: "plan" });
    expect(plan.thread.params).toMatchObject({ sandbox: "read-only", approvalPolicy: "on-request" });
    expect(sandboxOverride(plan.thread.params)).toEqual(CLOSED);
  });

  it("gives codex exec the same boundary and the chosen effort", async () => {
    const { runtime, turn } = await setup("exec");
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "auto" });

    const full = (await turn(runtime, sessionId, { mode: "full", reasoningEffort: "high" })).exec.params;
    expect(full.join(" ")).toContain('--sandbox danger-full-access -c approval_policy="never"');
    expect(full).toContain('model_reasoning_effort="high"');
    expect(full.join(" ")).not.toContain("sandbox_workspace_write");

    const auto = (await turn(runtime, sessionId, { mode: "auto" })).exec.params;
    expect(auto.join(" ")).toContain('--sandbox workspace-write -c approval_policy="never"');
    expect(auto).toContain("sandbox_workspace_write.network_access=false");
    expect(auto).toContain("sandbox_workspace_write.writable_roots=[]");

    // Ask and plan cannot ask anyone here, so nothing is left to Codex's own reviewer.
    for (const mode of ["ask", "plan"] as const) {
      const args = (await turn(runtime, sessionId, { mode })).exec.params.join(" ");
      expect(args, mode).toContain('--sandbox read-only -c approval_policy="never"');
    }
  });

  it("keeps web search on cached results in every mode but full access", async () => {
    const { runtime, turn } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "auto" });
    const webSearch = (params: Record<string, unknown>) =>
      (params["config"] as Record<string, unknown> | undefined)?.["web_search"];

    for (const mode of ["auto", "ask", "plan"] as const) {
      expect(webSearch((await turn(runtime, sessionId, { mode })).thread.params), mode).toBe("cached");
    }
    expect(webSearch((await turn(runtime, sessionId, { mode: "full" })).thread.params)).toBeUndefined();
  });

  // Said outright, so a project config cannot turn it back on.
  it("keeps web search off when the Codex config turns it off", async () => {
    const { runtime, turn } = await setup("app-server", 'web_search = "disabled"\n');
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "auto" });
    const { thread } = await turn(runtime, sessionId);
    expect(thread.params["config"]).toMatchObject({ web_search: "disabled" });
  });

  it("holds the writable folders to the workspace, whatever the thread stored", async () => {
    const { runtime, turn, dir } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "auto" });
    for (const mode of ["auto", "ask", "plan"] as const) {
      const { init, thread } = await turn(runtime, sessionId, { mode });
      expect(thread.params["runtimeWorkspaceRoots"], mode).toEqual([dir]);
      expect(init.params, mode).toMatchObject({ capabilities: { experimentalApi: true } });
    }
    const full = await turn(runtime, sessionId, { mode: "full" });
    expect(full.thread.params).not.toHaveProperty("runtimeWorkspaceRoots");
  });

  it("asks the person for approvals, never Codex's own reviewer", async () => {
    const { runtime, turn } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "plan" });
    expect((await turn(runtime, sessionId, { mode: "plan" })).thread.params["approvalsReviewer"]).toBe("user");
    expect((await turn(runtime, sessionId, { mode: "ask" })).thread.params["approvalsReviewer"]).toBe("user");
  });

  it("asks before leaving the workspace in edits mode, and lets Codex's reviewer answer in review mode", async () => {
    const { runtime, turn } = await setup();
    const { sessionId, mode } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex" });
    expect(mode).toBe("edits");
    const boundary = { sandbox: "workspace-write", approvalPolicy: "on-request" };
    const edits = (await turn(runtime, sessionId)).thread.params;
    expect(edits).toMatchObject({ ...boundary, approvalsReviewer: "user" });
    expect(sandboxOverride(edits)).toEqual(CLOSED);
    const review = (await turn(runtime, sessionId, { mode: "review" })).thread.params;
    expect(review).toMatchObject({ ...boundary, approvalsReviewer: "auto_review" });
    expect(sandboxOverride(review)).toEqual(CLOSED);
  });

  it("sends nothing when Codex reports another reviewer than the chat's", async () => {
    const { runtime, dir } = await setup("app-server", "", null, "auto_review");
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "edits" });
    await runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "go" }));
    await runtime.waitForIdle(sessionId);
    expect(runtime.peekSession(sessionId)!.error).toContain("did not use the permission");
    expect(await readFile(join(dir, "requests.ndjson"), "utf8")).not.toContain("turn/start");
  });

  it("accepts matching granular approval policy in full and auto modes across start and resume", async () => {
    const { runtime, turn } = await setup("app-server", "", null, "user", false, ELICITATION_ONLY);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "full" });
    await turn(runtime, sessionId, { mode: "full" });
    expect(runtime.peekSession(sessionId)).toMatchObject({ status: "idle", error: null });
    const resumed = await turn(runtime, sessionId, { mode: "auto" });
    expect(resumed.thread.method).toBe("thread/resume");
    expect(runtime.peekSession(sessionId)).toMatchObject({ status: "idle", error: null });
  });

  it("sends nothing in full access when Codex reports auto_review instead of user", async () => {
    const { runtime, dir } = await setup("app-server", "", null, "auto_review", false, ELICITATION_ONLY);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "full" });
    await runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "go" }));
    await runtime.waitForIdle(sessionId);
    expect(runtime.peekSession(sessionId)!.error).toContain("did not use the permission");
    expect(await readFile(join(dir, "requests.ndjson"), "utf8")).not.toContain("turn/start");
  });

  it.each([
    "never",
    { granular: { sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: false } },
  ])("sends nothing in full access when Codex reports another approval policy: %o", async (reportedPolicy) => {
    const { runtime, dir } = await setup("app-server", "", null, null, false, reportedPolicy);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "full" });
    await runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "go" }));
    await runtime.waitForIdle(sessionId);
    expect(runtime.peekSession(sessionId)!.error).toContain("did not use the permission");
    expect(await readFile(join(dir, "requests.ndjson"), "utf8")).not.toContain("turn/start");
  });

  it.each(["ask", "edits", "review"] as const)("keeps codex exec read-only in %s mode, where it cannot ask", async (mode) => {
    const { runtime, turn } = await setup("exec");
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode });
    expect((await turn(runtime, sessionId)).exec.params.join(" ")).toContain("--sandbox read-only");
  });

  it.each([
    { type: "dangerFullAccess" },
    { type: "workspaceWrite", writableRoots: ["/somewhere/else"], networkAccess: false },
    { type: "workspaceWrite", writableRoots: [], networkAccess: true },
  ])("sends nothing when Codex reports a wider sandbox: %o", async (sandbox) => {
    const { runtime, dir } = await setup("app-server", "", sandbox);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "auto" });
    await runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "go" }));
    await runtime.waitForIdle(sessionId);

    expect(runtime.peekSession(sessionId)).toMatchObject({ status: "error" });
    expect(runtime.peekSession(sessionId)!.error).toContain("did not close its sandbox");
    expect(await readFile(join(dir, "requests.ndjson"), "utf8")).not.toContain("turn/start");
  });

  it("sends nothing from plan mode when Codex reports a writable workspace", async () => {
    const writable = { type: "workspaceWrite", writableRoots: [], networkAccess: false };
    const { runtime, dir } = await setup("app-server", "", writable);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "plan" });
    await runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "go" }));
    await runtime.waitForIdle(sessionId);

    expect(runtime.peekSession(sessionId)!.error).toContain("did not close its sandbox");
    expect(await readFile(join(dir, "requests.ndjson"), "utf8")).not.toContain("turn/start");
  });

  it("takes no other access mode while a reply is running", async () => {
    const { runtime } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "full" });
    await runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "go" }));

    await expect(runtime.updateSettings(sessionId, { mode: "plan" })).rejects.toThrow("keeps its access mode");
    expect((await runtime.updateSettings(sessionId, { model: "m1" })).mode).toBe("full");
    await runtime.waitForIdle(sessionId);
    expect((await runtime.updateSettings(sessionId, { mode: "plan" })).mode).toBe("plan");
  });

  it("keeps codex exec web search cached unless the config turns it off", async () => {
    const { runtime, turn, dir } = await setup("exec");
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "auto" });
    expect((await turn(runtime, sessionId)).exec.params).toContain('web_search="cached"');
    expect((await turn(runtime, sessionId, { mode: "full" })).exec.params.join(" ")).not.toContain("web_search");

    // A key inside a table is not the top-level setting.
    await writeFile(join(dir, "config.toml"), '[profiles.x]\nweb_search = "disabled"\n', "utf8");
    expect((await turn(runtime, sessionId, { mode: "auto" })).exec.params).toContain('web_search="cached"');
    await writeFile(join(dir, "config.toml"), 'web_search = "disabled"\n', "utf8");
    expect((await turn(runtime, sessionId)).exec.params).toContain('web_search="disabled"');
  });

  it("does not let a message give a chat more access than it has", async () => {
    const { runtime, turn } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "auto" });

    await expect(
      runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "go", mode: "full" }), {
        noWiderAccess: true,
      }),
    ).rejects.toThrow("This chat is in auto mode");
    expect(runtime.peekSession(sessionId)).toMatchObject({ mode: "auto", messages: [] });

    // A narrower mode is always taken.
    await rm(join(dirs.at(-1)!, "requests.ndjson"), { force: true });
    await runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "go", mode: "plan" }), {
      noWiderAccess: true,
    });
    await runtime.waitForIdle(sessionId);
    expect(runtime.peekSession(sessionId)!.mode).toBe("plan");
    expect((await turn(runtime, sessionId)).thread.params).toMatchObject({ sandbox: "read-only" });
  });

  it("keeps auto for a provider whose auto mode is already unrestricted", async () => {
    const { runtime } = await setup();
    const created = await runtime.createSession({ workspaceId: "ws-1", provider: "claude", mode: "full" });
    expect(created.mode).toBe("auto");
    const changed = await runtime.updateSettings(created.sessionId, { mode: "full" });
    expect(changed.mode).toBe("auto");
  });
});

describe("chat settings", () => {
  it("keeps the effort while the model stays, and drops it when asked or when the model changes", async () => {
    const { runtime, turn } = await setup();
    const { sessionId } = await runtime.createSession({
      workspaceId: "ws-1",
      provider: "codex",
      mode: "auto",
      model: "m1",
      reasoningEffort: "high",
    });

    expect((await turn(runtime, sessionId)).turn.params["effort"]).toBe("high");
    expect((await turn(runtime, sessionId, { model: "m1" })).turn.params["effort"]).toBe("high");
    expect((await turn(runtime, sessionId, { reasoningEffort: null })).turn.params).not.toHaveProperty("effort");

    await turn(runtime, sessionId, { reasoningEffort: "low" });
    const other = await turn(runtime, sessionId, { model: "m2" });
    expect(other.turn.params).not.toHaveProperty("effort");
    expect(other.thread.params["model"]).toBe("m2");
  });

  it("saves a change without a message, so the next turn that anything starts uses it", async () => {
    const { runtime, start, turn, events } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "full" });
    await turn(runtime, sessionId);

    events.length = 0;
    const changed = await runtime.updateSettings(sessionId, { mode: "ask", model: "m1", reasoningEffort: "low" });
    expect(changed).toMatchObject({ mode: "ask", model: "m1", reasoningEffort: "low" });
    expect(events.map((e) => e.type)).toContain("chat_session_updated");
    await runtime.dispose();

    const restarted = await start();
    const next = await turn(restarted, sessionId);
    expect(next.thread.params).toMatchObject({ sandbox: "workspace-write", approvalPolicy: "untrusted", model: "m1" });
    expect(next.turn.params["effort"]).toBe("low");
  });

  it("records the model and effort Codex reports for a chat that had none", async () => {
    const { runtime, turn } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex", mode: "auto" });

    await turn(runtime, sessionId);
    expect(runtime.peekSession(sessionId)).toMatchObject({ model: "configured-model", reasoningEffort: "max" });

    const next = await turn(runtime, sessionId);
    expect(next.thread.params["model"]).toBe("configured-model");
    expect(next.turn.params["effort"]).toBe("max");
  });

  it("keeps the chosen model and effort over what Codex reports", async () => {
    const { runtime, turn } = await setup();
    const { sessionId } = await runtime.createSession({
      workspaceId: "ws-1",
      provider: "codex",
      mode: "auto",
      model: "m1",
      reasoningEffort: "low",
    });
    await turn(runtime, sessionId);
    expect(runtime.peekSession(sessionId)).toMatchObject({ model: "m1", reasoningEffort: "low" });
  });

  it("goes back to the CLI default when a setting is cleared", async () => {
    const { runtime } = await setup();
    const { sessionId } = await runtime.createSession({
      workspaceId: "ws-1",
      provider: "codex",
      mode: "auto",
      model: "m1",
      reasoningEffort: "high",
    });
    const cleared = await runtime.updateSettings(sessionId, { model: null, reasoningEffort: null });
    expect(cleared.model).toBeUndefined();
    expect(cleared.reasoningEffort).toBeUndefined();
    expect(cleared.mode).toBe("auto");
  });
});

it("keeps speed within one chat through resume and drops it after an incompatible switch", async () => {
  const { runtime, turn, start } = await setup();
  const request = { workspaceId: "ws-1", provider: "codex" as const, model: "sol" };
  const { sessionId } = await runtime.createSession(request);
  await runtime.updateSettings(sessionId, { speed: "priority" });
  const first = await turn(runtime, sessionId);
  expect(first.thread.params.serviceTier).toBe("priority");
  expect(first.turn.params.serviceTier).toBe("priority");
  await runtime.dispose();
  const reopened = await start();
  expect((await turn(reopened, sessionId)).turn.params.serviceTier).toBe("priority");
  await reopened.updateSettings(sessionId, { model: "other", speed: null });
  await reopened.updateSettings(sessionId, { model: "sol" });
  expect((await turn(reopened, sessionId)).turn.params.serviceTier).toBe("default");
  expect((await reopened.createSession(request)).speed).toBeUndefined();
});
