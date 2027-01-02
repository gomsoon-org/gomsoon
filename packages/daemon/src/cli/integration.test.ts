import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon, type RunningDaemon } from "../index.js";
import { runCli } from "./run.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

async function createFakeProvider(dir: string): Promise<string> {
  const scriptPath = join(dir, "fake-claude.mjs");
  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    console.log(JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: msg.request_id,
        response: { models: [{ value: "default", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6" }] }
      }
    }));
    return;
  }
  if (msg.type === "user") {
    const text = typeof msg.message?.content === "string"
      ? msg.message.content
      : JSON.stringify(msg.message?.content ?? "");
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "fake-native-1" }));
    if (text.includes("SLOW_RUN")) {
      setTimeout(() => {
        console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Finished slowly." } } }));
        console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
        process.exit(0);
      }, 1500);
      return;
    }
    console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "CLI_REPLY_OK: " + text } } }));
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
    process.exit(0);
  }
});
`,
    "utf8",
  );
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

describe("gomsoon CLI integration against local daemon", () => {
  let daemon: RunningDaemon | undefined;
  let tempRoot: string | undefined;

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = undefined;
    }
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  async function invoke(argv: string[], stdinText?: string) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, {
      env: {
        GOMSOON_HOME: join(tempRoot!, "home"),
        GOMSOON_PORT: String(daemon!.port),
      },
      out: (line) => out.push(line),
      error: (line) => err.push(line),
      ...(stdinText === undefined ? {} : { stdin: async () => stdinText }),
    });
    return { code, out, err };
  }

  it("creates, lists, and removes worktrees against a real local daemon and git repo", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "gomsoon-cli-int-"));
    const homeDir = join(tempRoot, "home");
    const repoDir = join(tempRoot, "repo");
    await execFileAsync("mkdir", ["-p", repoDir]);
    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(join(repoDir, "README.md"), "# Test repo\n", "utf8");
    await git(repoDir, ["add", "README.md"]);
    await git(repoDir, ["commit", "-m", "chore: init"]);

    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0 },
      autoDiscoverDefaultAccounts: false,
    });

    // Register main repo as a workspace
    const wsRes = await fetch(`http://${daemon.host}:${daemon.port}/api/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: repoDir, name: "repo" }),
    });
    expect(wsRes.status).toBe(201);
    const { workspace: mainWs } = (await wsRes.json()) as { workspace: { id: string } };

    // Create worktree via CLI
    const created = await invoke([
      "worktree",
      "create",
      "--workspace",
      mainWs.id,
      "--branch",
      "cli-int-branch",
      "--base",
      "main",
      "--json",
    ]);
    expect(created.code).toBe(0);
    const createdJson = JSON.parse(created.out.join("\n"));
    expect(createdJson.created).toBe(true);
    expect(createdJson.workspace.git.branch).toBe("cli-int-branch");
    const wtId = createdJson.workspace.id as string;

    // List worktrees via CLI
    const listed = await invoke(["worktree", "list", "--workspace", mainWs.id, "--json"]);
    expect(listed.code).toBe(0);
    const listedJson = JSON.parse(listed.out.join("\n")) as Array<{ id: string }>;
    expect(listedJson.map((w) => w.id)).toContain(wtId);

    // Dirty the worktree so plain remove is blocked by daemon confirmation safety
    await writeFile(join(createdJson.workspace.cwd, "dirty.txt"), "uncommitted\n", "utf8");
    const blocked = await invoke(["worktree", "remove", wtId, "--json"]);
    expect(blocked.code).toBe(1);
    const blockedJson = JSON.parse(blocked.err.join("\n"));
    expect(blockedJson.error).toBe("confirmation_required");
    expect(blockedJson.removal.untracked).toContain("dirty.txt");

    // Force remove succeeds
    const removed = await invoke(["worktree", "remove", wtId, "--force", "--json"]);
    expect(removed.code).toBe(0);
    expect(JSON.parse(removed.out.join("\n")).status).toBe("archived");

    // List is now empty
    const afterList = await invoke(["worktree", "list", "--workspace", mainWs.id, "--json"]);
    expect(afterList.code).toBe(0);
    expect(JSON.parse(afterList.out.join("\n"))).toEqual([]);
  });

  it("runs chat search and returns structured JSON errors for unknown sessions", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "gomsoon-cli-search-"));
    const homeDir = join(tempRoot, "home");

    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0 },
      autoDiscoverDefaultAccounts: false,
    });

    const search = await invoke(["chat", "search", "nonexistent-needle", "--limit", "5", "--json"]);
    expect(search.code).toBe(0);
    const searchJson = JSON.parse(search.out.join("\n"));
    expect(searchJson).toMatchObject({ hits: [], more: false });

    const missingSend = await invoke(["chat", "send", "chat-missing-id", "hello", "--json"]);
    expect(missingSend.code).toBe(1);
    expect(missingSend.out).toEqual([]);
    const errJson = JSON.parse(missingSend.err.join("\n"));
    expect(errJson.error).toBeTruthy();
    expect(typeof errJson.message).toBe("string");

    const missingSteer = await invoke(["chat", "steer", "chat-missing-id", "adjust", "--json"]);
    expect(missingSteer.code).toBe(1);
    expect(JSON.parse(missingSteer.err.join("\n")).error).toBeTruthy();
  });

  it("discovers daemon port from GOMSOON_HOME/daemon.json and exits 1 when daemon is unreachable", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "gomsoon-cli-port-"));
    const homeDir = join(tempRoot, "home");

    daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0 },
      autoDiscoverDefaultAccounts: false,
    });

    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["chat", "list", "--json"], {
      env: { GOMSOON_HOME: homeDir },
      out: (line) => out.push(line),
      error: (line) => err.push(line),
    });
    expect(code).toBe(0);
    expect(JSON.parse(out.join("\n"))).toEqual([]);

    await daemon.close();
    daemon = undefined;

    const downOut: string[] = [];
    const downErr: string[] = [];
    const downCode = await runCli(["chat", "list", "--json"], {
      env: { GOMSOON_HOME: homeDir },
      out: (line) => downOut.push(line),
      error: (line) => downErr.push(line),
    });
    expect(downCode).toBe(1);
    expect(downOut).toEqual([]);
    expect(JSON.parse(downErr.join("\n")).error).toBe("daemon_unreachable");
  });

  it("sends prompts with --wait, handles --timeout (exit 124), steers active runs, and searches history end-to-end", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "gomsoon-cli-e2e-"));
    const homeDir = join(tempRoot, "home");
    const workDir = join(tempRoot, "workspace");
    await mkdir(workDir, { recursive: true });
    const fakeClaude = await createFakeProvider(tempRoot);

    daemon = await startDaemon({
      homeDir,
      config: {
        host: "127.0.0.1",
        port: 0,
        providers: {
          claude: {
            command: fakeClaude,
            env: {},
            unsetEnv: [],
            enabled: true,
            additionalModels: [],
          },
        },
      },
      autoDiscoverDefaultAccounts: false,
    });

    const wsRes = await fetch(`http://${daemon.host}:${daemon.port}/api/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: workDir, name: "demo-ws" }),
    });
    expect(wsRes.status).toBe(201);
    const { workspace } = (await wsRes.json()) as { workspace: { id: string } };

    // Send to a new chat with --wait and --json
    const sent = await invoke([
      "chat",
      "send",
      "--workspace",
      workspace.id,
      "--provider",
      "claude",
      "unique-cli-token-42",
      "--wait",
      "--timeout",
      "10s",
      "--json",
    ]);
    expect(sent.code).toBe(0);
    const sentJson = JSON.parse(sent.out.join("\n"));
    expect(sentJson.status).toBe("idle");
    expect(sentJson.response).toContain("CLI_REPLY_OK:");
    expect(sentJson.response).toContain("unique-cli-token-42");
    const sessionId = sentJson.sessionId as string;

    // Steer on idle chat must fail with exit 1 (no_active_run)
    const idleSteer = await invoke(["chat", "steer", sessionId, "should fail", "--json"]);
    expect(idleSteer.code).toBe(1);
    expect(JSON.parse(idleSteer.err.join("\n")).error).toBe("no_active_run");

    // Search finds the real message stored by the daemon
    const found = await invoke(["chat", "search", "unique-cli-token-42", "--json"]);
    expect(found.code).toBe(0);
    const foundJson = JSON.parse(found.out.join("\n")) as { hits: Array<{ sessionId: string }> };
    expect(foundJson.hits.some((hit) => hit.sessionId === sessionId)).toBe(true);

    // Send a slow prompt with a short timeout -> exit 124
    const timedOut = await invoke([
      "chat",
      "send",
      sessionId,
      "SLOW_RUN",
      "--wait",
      "--timeout",
      "150ms",
      "--json",
    ]);
    expect(timedOut.code).toBe(124);
    expect(timedOut.out).toEqual([]);
    const timeoutErr = JSON.parse(timedOut.err.join("\n"));
    expect(timeoutErr.error).toBe("timeout");
    expect(timeoutErr.sessionId).toBe(sessionId);

    // While SLOW_RUN is still active, chat steer succeeds
    const steered = await invoke(["chat", "steer", sessionId, "wrap up quickly", "--json"]);
    expect(steered.code).toBe(0);
    expect(JSON.parse(steered.out.join("\n")).sessionId).toBe(sessionId);
  });
});
