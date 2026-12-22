import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentProfile,
  DaemonServerMessage,
  ImportAllActiveSessionsResponse,
  ImportedSessionRecord,
  NativeSessionsListResponse,
  ProviderCatalogSnapshot,
  SessionTranscript,
  WorkspaceRecord,
} from "@gomsoon/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startDaemon, type RunningDaemon } from "./index.js";

function openWs(url: string): Promise<{
  ws: WebSocket;
  nextMessage: () => Promise<DaemonServerMessage>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue: DaemonServerMessage[] = [];
    const waiters: Array<(msg: DaemonServerMessage) => void> = [];

    ws.on("message", (data) => {
      const parsed = JSON.parse(data.toString()) as DaemonServerMessage;
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else queue.push(parsed);
    });

    ws.once("open", () => {
      resolve({
        ws,
        nextMessage: () =>
          queue.length > 0
            ? Promise.resolve(queue.shift()!)
            : new Promise<DaemonServerMessage>((res, rej) => {
                const timer = setTimeout(
                  () => rej(new Error("Timed out waiting for WS message")),
                  3000,
                );
                waiters.push((msg) => {
                  clearTimeout(timer);
                  res(msg);
                });
              }),
      });
    });

    ws.once("error", reject);
  });
}

async function createFakeClaude(dir: string): Promise<string> {
  const scriptPath = join(dir, "fake-claude");
  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    process.stdout.write(JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: msg.request_id,
        response: {
          models: [{ value: "default", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6" }]
        }
      }
    }) + "\\n");
  }
});
`,
    "utf8",
  );
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

describe("@gomsoon/daemon", () => {
  let daemon: RunningDaemon | undefined;
  let tempHome: string | undefined;
  const openSockets: WebSocket[] = [];

  afterEach(async () => {
    for (const sock of openSockets.splice(0)) {
      if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
        sock.close();
      }
    }
    if (daemon) {
      await daemon.close();
      daemon = undefined;
    }
    if (tempHome) {
      await rm(tempHome, { recursive: true, force: true });
      tempHome = undefined;
    }
  });

  it("serves /healthz and persists sidebar ordering atomically", async () => {
    tempHome = await mkdtemp(join(tmpdir(), "gomsoon-daemon-test-"));
    daemon = await startDaemon({
      homeDir: tempHome,
      config: { host: "127.0.0.1", port: 0 },
    });

    const healthRes = await fetch(`http://${daemon.host}:${daemon.port}/healthz`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; service: string };
    expect(health.ok).toBe(true);
    expect(health.service).toBe("gomsoon-daemon");

    const updated = await daemon.updateSidebarState({
      projectOrder: ["proj-a", "proj-b"],
      pinnedWorkspaceIds: ["ws-1"],
    });
    expect(updated.version).toBe(1);
    expect(updated.projectOrder).toEqual(["proj-a", "proj-b"]);

    const sidebarRes = await fetch(`http://${daemon.host}:${daemon.port}/api/sidebar`);
    const sidebarJson = (await sidebarRes.json()) as { projectOrder: string[] };
    expect(sidebarJson.projectOrder).toEqual(["proj-a", "proj-b"]);
  });

  it("supports PATCH /api/sidebar partial merge, CORS preflight, validation errors, and restart persistence", async () => {
    tempHome = await mkdtemp(join(tmpdir(), "gomsoon-daemon-test-"));
    daemon = await startDaemon({
      homeDir: tempHome,
      config: { host: "127.0.0.1", port: 0 },
    });
    const baseUrl = `http://${daemon.host}:${daemon.port}`;

    const preflight = await fetch(`${baseUrl}/api/sidebar`, {
      method: "OPTIONS",
      headers: { origin: "http://127.0.0.1:5175" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5175");

    const untrustedPreflight = await fetch(`${baseUrl}/api/sidebar`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    });
    expect(untrustedPreflight.status).toBe(204);
    expect(untrustedPreflight.headers.get("access-control-allow-origin")).toBeNull();

    const res1 = await fetch(`${baseUrl}/api/sidebar`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectOrder: ["proj-b", "proj-a"],
        workspaceOrderByProject: { "proj-a": ["ws-2", "ws-1"] },
        workspaceSort: "manual",
        visibility: { showArchived: true },
      }),
    });
    expect(res1.status).toBe(200);
    const s1 = (await res1.json()) as {
      version: number;
      visibility: { showArchived: boolean; showEmptyProjects: boolean; compactMode: boolean };
    };
    expect(s1.version).toBe(1);
    expect(s1.visibility).toEqual({
      showArchived: true,
      showEmptyProjects: true,
      compactMode: false,
    });

    const res2 = await fetch(`${baseUrl}/api/sidebar`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        visibility: { compactMode: true },
        workspaceOrderByProject: { "proj-b": ["ws-9"] },
      }),
    });
    expect(res2.status).toBe(200);

    const invalidRes = await fetch(`${baseUrl}/api/sidebar`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceSort: "invalid-sort" }),
    });
    expect(invalidRes.status).toBe(400);

    const badJsonRes = await fetch(`${baseUrl}/api/sidebar`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });
    expect(badJsonRes.status).toBe(400);

    await daemon.close();
    daemon = await startDaemon({
      homeDir: tempHome,
      config: { host: "127.0.0.1", port: 0 },
    });

    const restored = daemon.getSidebarState();
    expect(restored.version).toBe(2);
    expect(restored.projectOrder).toEqual(["proj-b", "proj-a"]);
    expect(restored.workspaceOrderByProject).toEqual({
      "proj-a": ["ws-2", "ws-1"],
      "proj-b": ["ws-9"],
    });
    expect(restored.workspaceSort).toBe("manual");
    expect(restored.visibility).toEqual({
      showArchived: true,
      showEmptyProjects: true,
      compactMode: true,
    });
  });

  it("serializes concurrent sidebar updates without losing patches or skipping versions", async () => {
    tempHome = await mkdtemp(join(tmpdir(), "gomsoon-daemon-test-"));
    daemon = await startDaemon({
      homeDir: tempHome,
      config: { host: "127.0.0.1", port: 0 },
    });
    const baseUrl = `http://${daemon.host}:${daemon.port}`;

    const patches = [
      { projectOrder: ["p2", "p1"] },
      { visibility: { compactMode: true } },
      { visibility: { showArchived: true } },
      { visibility: { showEmptyProjects: false } },
      { pinnedWorkspaceIds: ["w1", "w2"] },
      { workspaceSort: "created" as const },
      { workspaceOrderByProject: { p1: ["w1", "w3"] } },
      { workspaceOrderByProject: { p2: ["w2"] } },
    ];

    const responses = await Promise.all(
      patches.map((patch) =>
        fetch(`${baseUrl}/api/sidebar`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(patch),
        }),
      ),
    );
    for (const r of responses) {
      expect(r.status).toBe(200);
    }

    const finalState = daemon.getSidebarState();
    expect(finalState.version).toBe(patches.length);
    expect(finalState.projectOrder).toEqual(["p2", "p1"]);
    expect(finalState.pinnedWorkspaceIds).toEqual(["w1", "w2"]);
    expect(finalState.workspaceSort).toBe("created");
    expect(finalState.visibility).toEqual({
      showArchived: true,
      showEmptyProjects: false,
      compactMode: true,
    });
    expect(finalState.workspaceOrderByProject).toEqual({
      p1: ["w1", "w3"],
      p2: ["w2"],
    });
  });

  it("broadcasts sidebar and catalog updates over WebSocket to all connected clients and handles bad WS frames safely", async () => {
    tempHome = await mkdtemp(join(tmpdir(), "gomsoon-daemon-test-"));
    daemon = await startDaemon({
      homeDir: tempHome,
      config: { host: "127.0.0.1", port: 0 },
    });
    const wsUrl = `ws://${daemon.host}:${daemon.port}/ws`;
    const baseUrl = `http://${daemon.host}:${daemon.port}`;

    const clientA = await openWs(wsUrl);
    const clientB = await openWs(wsUrl);
    openSockets.push(clientA.ws, clientB.ws);

    const helloA = await clientA.nextMessage();
    const helloB = await clientB.nextMessage();
    expect(helloA.type).toBe("hello");
    expect(helloB.type).toBe("hello");

    // Client A updates via WebSocket
    clientA.ws.send(
      JSON.stringify({
        type: "update_sidebar_state",
        requestId: "r-1",
        patch: { pinnedWorkspaceIds: ["ws-pinned"] },
      }),
    );

    const updA = await clientA.nextMessage();
    const updB = await clientB.nextMessage();
    expect(updA.type).toBe("sidebar_state_updated");
    expect(updB.type).toBe("sidebar_state_updated");
    if (updB.type === "sidebar_state_updated") {
      expect(updB.sidebarState.version).toBe(1);
      expect(updB.sidebarState.pinnedWorkspaceIds).toEqual(["ws-pinned"]);
    }

    // Client A sends invalid WS frame -> receives error without breaking Client B
    clientA.ws.send("{bad");
    const errA = await clientA.nextMessage();
    expect(errA.type).toBe("error");

    // Update catalog via PUT /api/sidebar/catalog -> persisted & broadcast to both clients
    const putRes = await fetch(`${baseUrl}/api/sidebar/catalog`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projects: [{ id: "p1", name: "gomsoon" }],
        workspaces: [
          {
            id: "ws-pinned",
            projectId: "p1",
            name: "Sync sidebar",
            createdAt: "2026-12-22T08:00:00.000Z",
            updatedAt: "2026-12-22T09:00:00.000Z",
          },
        ],
      }),
    });
    expect(putRes.status).toBe(200);

    const catA = await clientA.nextMessage();
    const catB = await clientB.nextMessage();
    expect(catA.type).toBe("catalog_updated");
    expect(catB.type).toBe("catalog_updated");

    const getRes = await fetch(`${baseUrl}/api/sidebar/catalog`);
    expect(getRes.status).toBe(200);
    const catalogJson = (await getRes.json()) as {
      projects: Array<{ id: string }>;
      workspaces: Array<{ id: string }>;
    };
    expect(catalogJson.projects.map((p) => p.id)).toEqual(["p1"]);
    expect(catalogJson.workspaces.map((w) => w.id)).toEqual(["ws-pinned"]);
  });

  it("does not mutate in-memory state or leak temp files when atomic disk write fails", async () => {
    tempHome = await mkdtemp(join(tmpdir(), "gomsoon-daemon-test-"));
    daemon = await startDaemon({
      homeDir: tempHome,
      config: { host: "127.0.0.1", port: 0 },
    });

    // Replace sidebar-state.json target with a directory so rename() fails with EISDIR
    await mkdir(join(tempHome, "sidebar-state.json"));

    await expect(
      daemon.updateSidebarState({ projectOrder: ["should-not-stick"] }),
    ).rejects.toThrow();

    expect(daemon.getSidebarState().version).toBe(0);
    expect(daemon.getSidebarState().projectOrder).toEqual([]);

    const entries = await readdir(tempHome);
    expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("exposes provider catalogs without leaking secrets and persists agent profiles across restarts", async () => {
    tempHome = await mkdtemp(join(tmpdir(), "gomsoon-daemon-providers-"));
    const fakeClaude = await createFakeClaude(tempHome);
    const secret = "sk-daemon-secret-never-expose";

    daemon = await startDaemon({
      homeDir: tempHome,
      config: {
        host: "127.0.0.1",
        port: 0,
        appendSystemPrompt: "Daemon system instruction.",
        providerEnv: {
          claude: {
            ANTHROPIC_API_KEY: secret,
            CLAUDE_CONFIG_DIR: join(tempHome, "empty-claude"),
          },
        },
        providers: {
          claude: {
            command: fakeClaude,
            env: {},
            unsetEnv: [],
            enabled: true,
            additionalModels: [],
          },
          codex: {
            command: join(tempHome, "missing-codex"),
            env: {},
            unsetEnv: [],
            enabled: true,
            additionalModels: [],
          },
          gemini: {
            env: {},
            unsetEnv: [],
            enabled: false,
            additionalModels: [],
          },
        },
      },
    });

    const baseUrl = `http://${daemon.host}:${daemon.port}`;

    // GET /api/providers returns all 3 snapshots without leaking secret env values
    const providersRes = await fetch(`${baseUrl}/api/providers`);
    expect(providersRes.status).toBe(200);
    const providersRaw = await providersRes.text();
    expect(providersRaw).not.toContain(secret);
    const { providers } = JSON.parse(providersRaw) as {
      providers: ProviderCatalogSnapshot[];
    };
    expect(providers).toHaveLength(3);
    expect(providers.find((p) => p.provider === "claude")?.models[0]?.id).toBe(
      "claude-opus-5-6",
    );
    expect(providers.find((p) => p.provider === "codex")?.error?.code).toBe("binary_not_found");
    expect(providers.find((p) => p.provider === "gemini")?.error?.code).toBe("disabled");

    // GET /api/providers/:id/models
    const claudeRes = await fetch(`${baseUrl}/api/providers/claude/models`);
    expect(claudeRes.status).toBe(200);
    const unknownRes = await fetch(`${baseUrl}/api/providers/not-a-provider/models`);
    expect(unknownRes.status).toBe(404);

    // POST /api/providers/refresh
    const refreshRes = await fetch(`${baseUrl}/api/providers/refresh`, { method: "POST" });
    expect(refreshRes.status).toBe(200);

    // PUT /api/profiles/:id rejects invalid payload and mismatched ID
    const badRes = await fetch(`${baseUrl}/api/profiles/review-1`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "other-id", name: "Mismatch", provider: "claude" }),
    });
    expect(badRes.status).toBe(400);

    // Malformed percent-encoding returns 400 instead of 500
    const badProviderEncoding = await fetch(`${baseUrl}/api/providers/%ZZ/models`);
    expect(badProviderEncoding.status).toBe(400);
    const badProfileEncoding = await fetch(`${baseUrl}/api/profiles/%ZZ`, { method: "DELETE" });
    expect(badProfileEncoding.status).toBe(400);

    // PUT /api/profiles/:id persists profile with 0600 permissions
    const putRes = await fetch(`${baseUrl}/api/profiles/review-1`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "review-1",
        name: "Strict Reviewer",
        provider: "claude",
        model: "claude-opus-5-6",
        reasoningEffort: "high",
        systemPrompt: "Audit thoroughly.",
      }),
    });
    expect(putRes.status).toBe(200);
    const configPath = join(tempHome, "config.json");
    const cfgStat = await stat(configPath);
    expect(cfgStat.mode & 0o777).toBe(0o600);

    // External edits to config.json while daemon is running are preserved on next profile write
    const diskConfig = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    diskConfig["appendSystemPrompt"] = "Externally added prompt.";
    await writeFile(configPath, JSON.stringify(diskConfig, null, 2), "utf8");

    const putRes2 = await fetch(`${baseUrl}/api/profiles/review-2`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "review-2",
        name: "Second Profile",
        provider: "codex",
      }),
    });
    expect(putRes2.status).toBe(200);
    const afterExternalEdit = JSON.parse(await readFile(configPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(afterExternalEdit["appendSystemPrompt"]).toBe("Externally added prompt.");

    // Corrupt config.json on disk is NOT silently overwritten by a profile PUT
    await writeFile(configPath, "{broken json", "utf8");
    const corruptPut = await fetch(`${baseUrl}/api/profiles/review-3`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "review-3",
        name: "Should Fail",
        provider: "claude",
      }),
    });
    expect(corruptPut.status).toBe(500);
    expect(await readFile(configPath, "utf8")).toBe("{broken json");

    // Restore valid config.json for restart & delete checks
    await writeFile(configPath, JSON.stringify(afterExternalEdit, null, 2), "utf8");

    // Resolve profile launch composes appendSystemPrompt + provider command/env
    const launch = daemon.resolveProfileLaunch("review-1");
    expect(launch.command).toBe(fakeClaude);
    expect(launch.composedSystemPrompt).toBe("Audit thoroughly.\n\nDaemon system instruction.");
    expect(launch.env["ANTHROPIC_API_KEY"]).toBe(secret);

    // Restart daemon and verify profile persisted in config.json
    await daemon.close();
    daemon = await startDaemon({
      homeDir: tempHome,
      config: { host: "127.0.0.1", port: 0 },
    });
    const listRes = await fetch(`http://${daemon.host}:${daemon.port}/api/profiles`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { profiles: AgentProfile[] };
    expect(listBody.profiles.map((p) => p.id)).toEqual(["review-1", "review-2"]);

    // DELETE /api/profiles/:id removes it and returns 404 on second delete
    const del1 = await fetch(`http://${daemon.host}:${daemon.port}/api/profiles/review-1`, {
      method: "DELETE",
    });
    expect(del1.status).toBe(200);
    const del2 = await fetch(`http://${daemon.host}:${daemon.port}/api/profiles/review-1`, {
      method: "DELETE",
    });
    expect(del2.status).toBe(404);
  });

  it("preserves sequential profile mutations when startDaemon receives initial agentProfiles", async () => {
    tempHome = await mkdtemp(join(tmpdir(), "gomsoon-daemon-embedder-"));
    daemon = await startDaemon({
      homeDir: tempHome,
      config: {
        host: "127.0.0.1",
        port: 0,
        agentProfiles: [{ id: "init-a", name: "Initial A", provider: "claude" }],
      },
    });

    await daemon.upsertAgentProfile({ id: "added-b", name: "Added B", provider: "codex" });
    await daemon.upsertAgentProfile({ id: "added-c", name: "Added C", provider: "gemini" });
    expect(daemon.listAgentProfiles().map((p) => p.id)).toEqual(["init-a", "added-b", "added-c"]);

    expect(await daemon.deleteAgentProfile("init-a")).toBe(true);
    await daemon.upsertAgentProfile({ id: "added-d", name: "Added D", provider: "claude" });
    expect(daemon.listAgentProfiles().map((p) => p.id)).toEqual(["added-b", "added-c", "added-d"]);
  });

  it("discovers native sessions, bulk-imports active sessions over HTTP, broadcasts WS updates, and guards transcript paths", async () => {
    tempHome = await mkdtemp(join(tmpdir(), "gomsoon-daemon-sessions-"));
    const claudeDir = join(tempHome, "fake-claude");
    const codexDir = join(tempHome, "fake-codex");
    const geminiDir = join(tempHome, "fake-gemini");
    const repoDir = join(tempHome, "repo-one");
    await mkdir(join(claudeDir, "projects", "-repo-one"), { recursive: true });
    await mkdir(join(codexDir, "sessions", "2026", "12", "22"), { recursive: true });
    await mkdir(join(geminiDir, "antigravity-cli", "cache"), { recursive: true });
    await mkdir(repoDir, { recursive: true });

    await writeFile(
      join(claudeDir, "projects", "-repo-one", "s-claude.jsonl"),
      `${JSON.stringify({
        type: "user",
        sessionId: "s-claude",
        cwd: repoDir,
        timestamp: "2026-12-22T06:00:00.000Z",
        message: { role: "user", content: "Inspect daemon session endpoints" },
      })}\n`,
      "utf8",
    );
    await writeFile(
      join(codexDir, "sessions", "2026", "12", "22", "rollout-2026-12-22T06-00-00-s-codex.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-12-22T06:05:00.000Z",
          type: "session_meta",
          payload: { id: "s-codex", cwd: repoDir },
        }),
        JSON.stringify({
          timestamp: "2026-12-22T06:05:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Check codex scanner" }],
          },
        }),
      ].join("\n"),
      "utf8",
    );

    daemon = await startDaemon({
      homeDir: join(tempHome, "home"),
      config: { host: "127.0.0.1", port: 0 },
      scannerRoots: { claudeDir, codexDir, geminiDir },
    });

    const baseUrl = `http://${daemon.host}:${daemon.port}`;
    const wsMessages: Array<{ type: string }> = [];
    const ws = new WebSocket(`ws://${daemon.host}:${daemon.port}/ws`);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      ws.on("message", (data) => {
        wsMessages.push(JSON.parse(data.toString("utf8")) as { type: string });
      });

      const listRes = await fetch(`${baseUrl}/api/sessions/native`);
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as NativeSessionsListResponse;
      expect(listBody.sessions).toHaveLength(2);
      expect(listBody.countsByProvider).toEqual({ claude: 1, codex: 1, antigravity: 0 });

      const importAllRes = await fetch(`${baseUrl}/api/sessions/import-all`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(importAllRes.status).toBe(200);
      const importAllBody = (await importAllRes.json()) as ImportAllActiveSessionsResponse;
      expect(importAllBody.importedCount).toBe(2);
      expect(importAllBody.workspacesCreated).toBe(1);

      // Wait briefly for WS broadcast
      await new Promise((r) => setTimeout(r, 50));
      expect(wsMessages.some((m) => m.type === "sessions_updated")).toBe(true);
    } finally {
      ws.close();
    }

    // Duplicate single import returns 409 Conflict
    const dupRes = await fetch(`${baseUrl}/api/sessions/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "claude", nativeId: "s-claude" }),
    });
    expect(dupRes.status).toBe(409);

    // Workspaces & imported sessions & transcript endpoints work
    const wsRes = await fetch(`${baseUrl}/api/workspaces`);
    const wsJson = (await wsRes.json()) as { workspaces: WorkspaceRecord[] };
    expect(wsJson.workspaces).toHaveLength(1);

    const impRes = await fetch(`${baseUrl}/api/sessions/imported`);
    const impJson = (await impRes.json()) as { sessions: ImportedSessionRecord[] };
    expect(impJson.sessions).toHaveLength(2);

    const firstId = impJson.sessions[0]!.id;
    const trRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(firstId)}/transcript`);
    expect(trRes.status).toBe(200);
    const trJson = (await trRes.json()) as SessionTranscript;
    expect(trJson.messages.length).toBeGreaterThan(0);

    // Path traversal blocked
    const traversalRes = await fetch(`${baseUrl}/api/sessions/..%2Fconfig/transcript`);
    expect(traversalRes.status).toBe(404);

    // Archive hides from default imported list, unarchive restores
    const archRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(firstId)}/archive`, {
      method: "POST",
    });
    expect(archRes.status).toBe(200);
    const afterArch = (await (await fetch(`${baseUrl}/api/sessions/imported`)).json()) as {
      sessions: ImportedSessionRecord[];
    };
    expect(afterArch.sessions).toHaveLength(1);

    const unarchRes = await fetch(
      `${baseUrl}/api/sessions/${encodeURIComponent(firstId)}/unarchive`,
      { method: "POST" },
    );
    expect(unarchRes.status).toBe(200);
    const afterUnarch = (await (await fetch(`${baseUrl}/api/sessions/imported`)).json()) as {
      sessions: ImportedSessionRecord[];
    };
    expect(afterUnarch.sessions).toHaveLength(2);
  });

  it("reads redacted config, reveals sensitive env on explicit request, patches config & sidebar atomically, and rejects invalid payloads", async () => {
    tempHome = await mkdtemp(join(tmpdir(), "gomsoon-daemon-config-api-"));
    const secret = "sk-ant-top-secret-value-42";
    daemon = await startDaemon({
      homeDir: tempHome,
      config: {
        host: "127.0.0.1",
        port: 0,
        appendSystemPrompt: "Initial prompt",
        providers: {
          claude: {
            enabled: true,
            env: {
              ANTHROPIC_API_KEY: secret,
              HTTP_PROXY: "http://127.0.0.1:8888",
            },
            unsetEnv: ["CLAUDECODE"],
            additionalModels: [],
          },
        },
      },
    });

    const baseUrl = `http://${daemon.host}:${daemon.port}`;
    const wsMessages: Array<{ type: string; config?: unknown; sidebarState?: unknown }> = [];
    const ws = new WebSocket(`ws://${daemon.host}:${daemon.port}/ws`);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      ws.on("message", (data) => {
        wsMessages.push(JSON.parse(data.toString("utf8")) as { type: string });
      });

      // GET /api/config masks sensitive env values by default
      const getRes = await fetch(`${baseUrl}/api/config`);
      expect(getRes.status).toBe(200);
      const getRaw = await getRes.text();
      expect(getRaw).not.toContain(secret);
      const getJson = JSON.parse(getRaw) as {
        config: {
          host: string;
          port: number;
          appendSystemPrompt: string;
          providers: Record<
            string,
            {
              enabled: boolean;
              env: Array<{ key: string; value: string | null; sensitive: boolean; masked: boolean }>;
            }
          >;
        };
      };
      const claudeEnv = getJson.config.providers["claude"]?.env ?? [];
      expect(claudeEnv.find((e) => e.key === "ANTHROPIC_API_KEY")).toEqual({
        key: "ANTHROPIC_API_KEY",
        value: null,
        sensitive: true,
        masked: true,
      });
      expect(claudeEnv.find((e) => e.key === "HTTP_PROXY")).toEqual({
        key: "HTTP_PROXY",
        value: "http://127.0.0.1:8888",
        sensitive: false,
        masked: false,
      });

      // POST /api/config/reveal-env returns explicit secret value and 404 on unknown key
      const revealRes = await fetch(`${baseUrl}/api/config/reveal-env`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "claude", key: "ANTHROPIC_API_KEY" }),
      });
      expect(revealRes.status).toBe(200);
      expect(await revealRes.json()).toEqual({
        provider: "claude",
        key: "ANTHROPIC_API_KEY",
        value: secret,
      });

      const missingReveal = await fetch(`${baseUrl}/api/config/reveal-env`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "claude", key: "NO_SUCH_KEY" }),
      });
      expect(missingReveal.status).toBe(404);

      // PATCH /api/config preserves untouched secrets, merges non-secret changes, writes 0600, broadcasts redacted WS event
      const patchRes = await fetch(`${baseUrl}/api/config`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          appendSystemPrompt: "Updated global prompt",
          relayUrl: "https://relay.gomsoon.dev",
          catalogRefreshTimeoutMs: 22_000,
          providers: {
            claude: {
              enabled: false,
              command: "/usr/local/bin/claude-custom",
              env: { HTTP_PROXY: null, EXTRA_FLAG: "1" },
            },
          },
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchRaw = await patchRes.text();
      expect(patchRaw).not.toContain(secret);

      // Untouched secret MUST still exist on disk and in reveal endpoint
      const revealAfterPatch = await fetch(`${baseUrl}/api/config/reveal-env`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "claude", key: "ANTHROPIC_API_KEY" }),
      });
      expect(revealAfterPatch.status).toBe(200);
      expect(((await revealAfterPatch.json()) as { value: string }).value).toBe(secret);

      // Config persisted with 0600 permissions
      const cfgPath = join(tempHome, "config.json");
      const cfgStat = await stat(cfgPath);
      expect(cfgStat.mode & 0o777).toBe(0o600);
      const onDisk = JSON.parse(await readFile(cfgPath, "utf8")) as {
        appendSystemPrompt: string;
        relayUrl?: string;
        providers?: { claude?: { enabled?: boolean; command?: string; env?: Record<string, string> } };
      };
      expect(onDisk.appendSystemPrompt).toBe("Updated global prompt");
      expect(onDisk.relayUrl).toBe("https://relay.gomsoon.dev");
      expect(onDisk.providers?.claude?.enabled).toBe(false);
      expect(onDisk.providers?.claude?.env?.["ANTHROPIC_API_KEY"]).toBe(secret);
      expect(onDisk.providers?.claude?.env?.["HTTP_PROXY"]).toBeUndefined();
      expect(onDisk.providers?.claude?.env?.["EXTRA_FLAG"]).toBe("1");

      // Invalid PATCH /api/config rejected with 400
      const badPatch = await fetch(`${baseUrl}/api/config`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ port: 99999 }),
      });
      expect(badPatch.status).toBe(400);

      // PATCH /api/sidebar updates visibility toggles, persists, and broadcasts
      const sidebarPatchRes = await fetch(`${baseUrl}/api/sidebar`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          visibility: { showArchived: true, compactMode: true },
        }),
      });
      expect(sidebarPatchRes.status).toBe(200);
      const sidebarUpdated = (await sidebarPatchRes.json()) as {
        version: number;
        visibility: { showArchived: boolean; showEmptyProjects: boolean; compactMode: boolean };
      };
      expect(sidebarUpdated.version).toBe(1);
      expect(sidebarUpdated.visibility).toEqual({
        showArchived: true,
        showEmptyProjects: true,
        compactMode: true,
      });

      const badSidebarPatch = await fetch(`${baseUrl}/api/sidebar`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ visibility: { compactMode: "yes" } }),
      });
      expect(badSidebarPatch.status).toBe(400);

      // Security checks on reveal-env & URL-credential redaction & 0644 -> 0600 tightening
      const proxyCreds = "http://alice:secretpass@proxy.internal:8080";
      const cfgPathForPermTest = join(tempHome, "config.json");
      await chmod(cfgPathForPermTest, 0o644);
      const credPatchRes = await fetch(`${baseUrl}/api/config`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          port: 7425,
          providers: { claude: { env: { HTTP_PROXY: proxyCreds } } },
        }),
      });
      expect(credPatchRes.status).toBe(200);
      const credPatchRaw = await credPatchRes.text();
      expect(credPatchRaw).not.toContain("secretpass");
      const tightenedStat = await stat(cfgPathForPermTest);
      expect(tightenedStat.mode & 0o777).toBe(0o600);

      // Subsequent profile save does NOT revert persisted port back to initial startDaemon override
      const profPut = await fetch(`${baseUrl}/api/profiles/keep-port`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "keep-port", name: "Keep Port", provider: "claude" }),
      });
      expect(profPut.status).toBe(200);
      const afterProfCfg = (await (await fetch(`${baseUrl}/api/config`)).json()) as {
        config: { port: number };
      };
      expect(afterProfCfg.config.port).toBe(7425);

      // Foreign Origin on PATCH /api/config is rejected with 403 (prevents RCE via provider command override)
      const badOriginPatch = await fetch(`${baseUrl}/api/config`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example.com",
        },
        body: JSON.stringify({ providers: { claude: { command: "/bin/sh" } } }),
      });
      expect(badOriginPatch.status).toBe(403);

      // Foreign Origin on reveal-env is rejected with 403
      const badOriginReveal = await fetch(`${baseUrl}/api/config/reveal-env`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example.com",
        },
        body: JSON.stringify({ provider: "claude", key: "ANTHROPIC_API_KEY" }),
      });
      expect(badOriginReveal.status).toBe(403);

      // DNS-rebinding Host header on reveal-env is rejected with 403
      const badHostReveal = await new Promise<number>((resolve, reject) => {
        import("node:http").then(({ request }) => {
          const r = request(
            {
              hostname: daemon!.host,
              port: daemon!.port,
              path: "/api/config/reveal-env",
              method: "POST",
              headers: {
                host: "evil.example.com",
                "content-type": "application/json",
              },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          r.on("error", reject);
          r.end(JSON.stringify({ provider: "claude", key: "ANTHROPIC_API_KEY" }));
        }, reject);
      });
      expect(badHostReveal).toBe(403);

      await new Promise((r) => setTimeout(r, 50));
      const configWs = wsMessages.find((m) => m.type === "config_updated");
      expect(configWs).toBeDefined();
      expect(JSON.stringify(configWs)).not.toContain(secret);
      expect(wsMessages.some((m) => m.type === "sidebar_state_updated")).toBe(true);
    } finally {
      ws.close();
    }
  });
});
