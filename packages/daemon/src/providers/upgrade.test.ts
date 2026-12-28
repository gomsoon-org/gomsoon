import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startDaemon } from "../index.js";

// Fixed pre-registration records, independent of the current picker and schema defaults.
it("reopens all four legacy identities and their settings on two consecutive starts", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-upgrade-"));
  const ids = ["claude", "codex", "antigravity", "gemini"] as const;
  const time = "2026-01-01T00:00:00.000Z";
  const save = (name: string, value: unknown) => writeFile(join(homeDir, name), JSON.stringify(value));
  try {
    await mkdir(join(homeDir, "chat-sessions"));
    await mkdir(join(homeDir, "schedules"));
    const agentProfiles = ids.map(provider => ({ id: provider, name: provider, provider }));
    await save("config.json", { agentProfiles });
    await save("accounts.json", {
      version: 2, providers: Object.fromEntries(ids.map(provider => [provider, {
        provider, accounts: [{ provider, id: "work-" + provider, label: "Work", kind: "isolated",
          createdAt: time, updatedAt: time }],
      }])),
    });
    for (const [i, provider] of ids.entries()) {
      const sessionId = "chat-" + provider;
      const mode = provider === "codex" ? "full" : "edits";
      await save("chat-sessions/" + sessionId + ".json", {
        sessionId, provider, mode, workspaceId: "ws-1", cwd: homeDir, title: provider, updatedAt: time,
        messages: [{ id: "reply", role: "assistant", text: provider + " reply", timestamp: time }],
      });
      const id = "sch-0000000" + i;
      await save("schedules/" + id + ".json", {
        id, provider, mode, name: null, prompt: provider, cwd: homeDir, model: null, reasoningEffort: null,
        cron: "0 9 * * *", timeZone: "UTC", maxRuns: null, endDate: null, archiveOnFinish: true,
        status: "paused", nextRunAt: null, runCount: 0, createdAt: time, updatedAt: time, runs: [],
      });
    }
    for (let boot = 0; boot < 2; boot++) {
      const daemon = await startDaemon({ homeDir, config: { host: "127.0.0.1", port: 0 }, autoDiscoverDefaultAccounts: false });
      try {
        const base = "http://127.0.0.1:" + daemon.port + "/api/";
        const { schedules } = await (await fetch(base + "schedules")).json();
        expect(daemon.listAgentProfiles()).toMatchObject(agentProfiles);
        for (const provider of ids) {
          const mode = provider === "codex" ? "full" : "edits";
          const { session } = await (await fetch(base + "chat/sessions/chat-" + provider)).json();
          expect(session).toMatchObject({ provider, mode, messages: [{ text: provider + " reply" }] });
          expect(daemon.getAccountsState().providers[provider].accounts)
            .toContainEqual(expect.objectContaining({ provider, id: "work-" + provider }));
          expect(schedules).toContainEqual(expect.objectContaining({ provider, mode, status: "paused" }));
        }
      } finally {
        await daemon.close();
      }
    }
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});
