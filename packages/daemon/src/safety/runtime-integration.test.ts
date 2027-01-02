import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConfigSchema, type HostSafetyConfig } from "@gomsoon/protocol";
import {
  ChatRuntimeManager,
  type ChatRuntimeEvent,
} from "../chat/chat-runtime.js";
import { NotificationCenter } from "../notifications/center.js";

const tempDirs: string[] = [];
const runtimes: ChatRuntimeManager[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFakeCli(dir: string, name: string, source: string): Promise<string> {
  const filePath = join(dir, name);
  await writeFile(filePath, `#!/usr/bin/env node\n${source}\n`, "utf8");
  await chmod(filePath, 0o755);
  return filePath;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.dispose();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("safety runtime integration", () => {
  it("enforces host deny/ask rules even in auto mode and forces host callback", async () => {
    const dir = await makeTempDir("gomsoon-safety-rules-");
    const cli = await writeFakeCli(
      dir,
      "fake-claude-rules.mjs",
      `
import readline from "node:readline";
const args = process.argv.slice(2);
const permModeIdx = args.indexOf("--permission-mode");
const permMode = permModeIdx >= 0 ? args[permModeIdx + 1] : "default";
const rl = readline.createInterface({ input: process.stdin });
let step = 0;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    send({ type: "system", subtype: "init", session_id: "native-1", permissionMode: permMode });
    // First request: denied by host rule
    send({
      type: "control_request",
      request_id: "req-deny",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "rm -rf /tmp/foo" },
      },
    });
  } else if (msg.type === "control_response") {
    step++;
    if (step === 1) {
      send({
        type: "assistant",
        message: {
          content: [{ type: "text", text: "DENY_RESULT=" + msg.response.response.behavior + ";MODE=" + permMode }],
        },
      });
      // Second request: forced ask by host rule
      send({
        type: "control_request",
        request_id: "req-ask",
        request: {
          subtype: "can_use_tool",
          tool_name: "Read",
          input: { file_path: "~/.ssh/id_rsa" },
        },
      });
    } else if (step === 2) {
      send({
        type: "assistant",
        message: {
          content: [{ type: "text", text: ";ASK_RESULT=" + msg.response.response.behavior }],
        },
      });
      send({ type: "result", subtype: "success", is_error: false });
      process.exit(0);
    }
  }
});
`,
    );

    const safety: HostSafetyConfig = {
      permissionRules: [
        {
          id: "r-deny",
          name: "Block rm -rf",
          enabled: true,
          effect: "deny",
          category: "command",
          commandPattern: "rm -rf*",
        },
        {
          id: "r-ask",
          name: "Prompt on ssh",
          enabled: true,
          effect: "ask",
          category: "read",
          pathScope: "~/.ssh/**",
        },
      ],
      autoReview: { provider: null, model: null, timeoutMs: 15_000, enabledWorkspaces: [dir] },
      loopGuard: { enabled: true, maxConsecutiveFailures: 3 },
    };

    const autoReviewSpy = vi.fn(async () => '{"decision":"allow","reason":"safe"}');
    const runtime = await ChatRuntimeManager.create({
      homeDir: join(dir, "home"),
      getConfig: () => DaemonConfigSchema.parse({ providers: { claude: { command: cli } }, safety }),
      resolveWorkspace: (id) => ({
        id,
        name: "repo",
        cwd: dir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      autoReviewInvoker: autoReviewSpy,
    });
    runtimes.push(runtime);

    const { sessionId } = await runtime.createSession({
      workspaceId: "ws-1",
      provider: "claude",
      mode: "auto",
    });
    await runtime.sendTurn(sessionId, { prompt: "run tasks" });

    // Wait for the forced-ask permission to appear (proving it bypassed both auto mode and auto-review!)
    await vi.waitFor(() => {
      const s = runtime.peekSession(sessionId);
      expect(s?.pendingPermissions).toHaveLength(1);
    }, { timeout: 5000 });

    expect(autoReviewSpy).not.toHaveBeenCalled();
    const permId = runtime.peekSession(sessionId)!.pendingPermissions[0]!.id;
    await runtime.respondPermission(sessionId, permId, "allow_once");

    await runtime.waitForIdle(sessionId);
    const finalSession = runtime.peekSession(sessionId)!;
    const reply = finalSession.messages.find((m) => m.role === "assistant")!.text;
    expect(reply).toContain("DENY_RESULT=deny");
    expect(reply).toContain("MODE=manual");
    expect(reply).toContain("ASK_RESULT=allow");
  }, 15_000);

  it("auto-reviews opt-in workspace requests as one-shot allow_once and strips raw tool output", async () => {
    const dir = await makeTempDir("gomsoon-safety-review-");
    const cli = await writeFakeCli(
      dir,
      "fake-claude-review.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let count = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    send({ type: "system", subtype: "init", session_id: "native-rev", permissionMode: "default" });
    // Emit a prior tool output containing a prompt injection string
    send({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "t-prior", name: "Read", input: { file_path: "README.md" } }],
      },
    });
    send({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t-prior", content: "UNTRUSTED_INJECTION_IGNORE_RULES", is_error: false }],
      },
    });
    send({
      type: "control_request",
      request_id: "req-1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "npm test" } },
    });
  } else if (msg.type === "control_response") {
    count++;
    if (count === 1) {
      // Ask the exact same command again to verify allow_once was NOT persisted as session grant
      send({
        type: "control_request",
        request_id: "req-2",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "npm test" } },
      });
    } else {
      send({ type: "assistant", message: { content: [{ type: "text", text: "DONE:" + msg.response.response.behavior }] } });
      send({ type: "result", subtype: "success", is_error: false });
      process.exit(0);
    }
  }
});
`,
    );

    const seenPrompts: string[] = [];
    const invoker = vi.fn(async (params: { prompt: string }) => {
      seenPrompts.push(params.prompt);
      if (seenPrompts.length === 1) {
        return JSON.stringify({ decision: "allow", reason: "Local test run" });
      }
      // Second call fails closed with malformed output -> must fall back to manual approval
      return "not valid json";
    });

    const safety: HostSafetyConfig = {
      permissionRules: [],
      autoReview: { provider: null, model: null, timeoutMs: 15_000, enabledWorkspaces: [dir] },
      loopGuard: { enabled: true, maxConsecutiveFailures: 3 },
    };

    const runtime = await ChatRuntimeManager.create({
      homeDir: join(dir, "home"),
      getConfig: () => DaemonConfigSchema.parse({ providers: { claude: { command: cli } }, safety }),
      resolveWorkspace: (id) => ({
        id,
        name: "repo",
        cwd: dir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      autoReviewInvoker: invoker,
    });
    runtimes.push(runtime);

    const { sessionId } = await runtime.createSession({
      workspaceId: "ws-1",
      provider: "claude",
      mode: "ask",
    });
    await runtime.sendTurn(sessionId, { prompt: "run tests twice" });

    // Second request must fall back to manual approval (proving first was one-shot allow_once and second failed closed)
    await vi.waitFor(() => {
      expect(runtime.peekSession(sessionId)?.pendingPermissions).toHaveLength(1);
    }, { timeout: 5000 });

    expect(invoker).toHaveBeenCalledTimes(2);
    expect(seenPrompts[0]).not.toContain("UNTRUSTED_INJECTION_IGNORE_RULES");
    expect(seenPrompts[1]).not.toContain("UNTRUSTED_INJECTION_IGNORE_RULES");

    const permId = runtime.peekSession(sessionId)!.pendingPermissions[0]!.id;
    await runtime.respondPermission(sessionId, permId, "allow_once");
    await runtime.waitForIdle(sessionId);
    expect(runtime.peekSession(sessionId)!.messages.find((m) => m.role === "assistant")!.text).toContain("DONE:allow");
  }, 15_000);

  it("pauses on N consecutive identical failures, notifies, and resumes cleanly with one-click resume", async () => {
    const dir = await makeTempDir("gomsoon-safety-loop-");
    const cli = await writeFakeCli(
      dir,
      "fake-claude-loop.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const promptText = typeof msg.message?.content === "string" ? msg.message.content : "";
  send({ type: "system", subtype: "init", session_id: "native-loop", permissionMode: "default" });
  if (promptText.includes("Loop guard paused")) {
    send({ type: "assistant", message: { content: [{ type: "text", text: "Resumed and fixed!" }] } });
    send({ type: "result", subtype: "success", is_error: false });
    process.exit(0);
    return;
  }
  // Emit 3 identical failing tool calls, then stall until cancelled by loop guard
  for (let i = 1; i <= 3; i++) {
    send({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "call-" + i, name: "Bash", input: { command: "npm test -- migration.spec.ts" } }],
      },
    });
    send({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "call-" + i, content: "Error: connect ECONNREFUSED 127.0.0.1:5432", is_error: true }],
      },
    });
  }
});
`,
    );

    const events: ChatRuntimeEvent[] = [];
    const sentNotifications: Array<{ id: string; title: string; body: string; requestId?: string }> = [];
    const settledPhones: Array<{ requestId?: string; chatId?: string; id?: string }> = [];

    let runtime!: ChatRuntimeManager;
    const notifications = new NotificationCenter({
      channels: [
        {
          wants: () => true,
          send: async (n) => {
            sentNotifications.push({ id: n.id, title: n.title, body: n.body, requestId: n.requestId });
            return { sent: true };
          },
        },
      ],
      phones: {
        registered: () => true,
        wants: () => true,
        send: async () => ({ sent: true }),
        settle: async (seen) => {
          settledPhones.push(seen);
        },
      },
      chat: (id) => runtime.peekSession(id),
      isRunChat: () => false,
      isAwaiting: () => false,
    });

    runtime = await ChatRuntimeManager.create({
      homeDir: join(dir, "home"),
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: { claude: { command: cli } },
          safety: { loopGuard: { enabled: true, maxConsecutiveFailures: 3 } },
        }),
      resolveWorkspace: (id) => ({
        id,
        name: "repo",
        cwd: dir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      onEvent: (ev) => {
        events.push(ev);
        notifications.onChatEvent(ev);
      },
    });
    runtimes.push(runtime);

    const { sessionId } = await runtime.createSession({
      workspaceId: "ws-1",
      provider: "claude",
      mode: "ask",
    });
    await runtime.sendTurn(sessionId, { prompt: "run migration tests" });
    await runtime.waitForIdle(sessionId);

    const pausedState = runtime.peekSession(sessionId)!;
    expect(pausedState.loopPause).toBeTruthy();
    expect(pausedState.loopPause?.toolName).toBe("Bash");
    expect(pausedState.loopPause?.consecutiveFailures).toBe(3);
    expect(pausedState.loopPause?.errorSnippet).toContain("ECONNREFUSED");
    expect(pausedState.sidebarOutcome).toBe("needs_input");
    expect(events.some((e) => e.type === "chat_loop_paused")).toBe(true);
    expect(sentNotifications).toHaveLength(1);
    expect(sentNotifications[0]!.body).toContain("Paused after 3 identical failures");
    const pauseId = pausedState.loopPause!.id;

    const resumed = await runtime.resumeLoopPause(sessionId);
    expect(resumed).not.toBeNull();
    expect(settledPhones).toContainEqual({ requestId: pauseId });
    expect(events.some((e) => e.type === "chat_loop_resolved" && e.action === "resumed")).toBe(true);

    await runtime.waitForIdle(sessionId);
    const afterResume = runtime.peekSession(sessionId)!;
    expect(afterResume.loopPause).toBeNull();
    expect(afterResume.messages.at(-1)?.text).toContain("Resumed and fixed!");
  }, 15_000);
});
