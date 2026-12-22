import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentProfile, ProviderCatalogSnapshot } from "@gomsoon/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon, type RunningDaemon } from "./index.js";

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

  afterEach(async () => {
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
    const afterExternalEdit = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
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
});
