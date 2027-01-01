import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AccountsStateSchema,
  DaemonConfigSchema,
  ProviderAccountSchema,
  type AccountsState,
  type ProviderAccount,
} from "@gomsoon/protocol";
import { AccountManager, AccountValidationError } from "./manager.js";
import { ProviderTurnFailure, TurnRouter, type AccountStoreAdapter } from "./turn-router.js";
import { startDaemon } from "../index.js";

const NOW = "2026-12-25T10:00:00.000Z";
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-ws-order-"));
  tempDirs.push(dir);
  return dir;
}

function makeAccount(
  id: string,
  label: string,
  extra: Partial<ProviderAccount> = {},
): ProviderAccount {
  return ProviderAccountSchema.parse({
    id,
    provider: "claude",
    label,
    kind: id.startsWith("default-") ? "default_cli" : "isolated",
    enabled: true,
    status: "ready",
    cooldownUntil: null,
    lastError: null,
    accountHint: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("AccountManager per-workspace account orders", () => {
  it("loads legacy accounts.json without workspaceOrders and keeps default order", async () => {
    const homeDir = await makeTempDir();
    const legacyDoc = {
      version: 2,
      providers: {
        claude: {
          provider: "claude",
          policy: { autoFallbackEnabled: true, waitOnAllExhaustedEnabled: true },
          accounts: [makeAccount("a1", "Personal"), makeAccount("a2", "Work")],
        },
        codex: { provider: "codex", accounts: [] },
        gemini: { provider: "gemini", accounts: [] },
      },
      unlinkedDefaultProviders: [],
      pendingOnboardingAccountIds: [],
    };
    await writeFile(join(homeDir, "accounts.json"), JSON.stringify(legacyDoc), "utf8");

    const manager = await AccountManager.create({
      homeDir,
      getConfig: () => DaemonConfigSchema.parse({}),
      autoDiscoverOnStart: false,
    });
    try {
      const pool = manager.getState().providers.claude;
      expect(pool.accounts.map((a) => a.id)).toEqual(["a1", "a2"]);
      expect(pool.workspaceOrders).toEqual({});
    } finally {
      await manager.dispose();
    }
  });

  it("sets, isolates, persists, and clears workspace orders without touching default or other workspaces", async () => {
    const homeDir = await makeTempDir();
    const initialDoc = {
      version: 1,
      providers: {
        claude: {
          provider: "claude",
          accounts: [
            makeAccount("a1", "Personal"),
            makeAccount("a2", "Work"),
            makeAccount("a3", "Backup"),
          ],
        },
        codex: { provider: "codex", accounts: [] },
        gemini: { provider: "gemini", accounts: [] },
      },
      unlinkedDefaultProviders: [],
      pendingOnboardingAccountIds: [],
    };
    await writeFile(join(homeDir, "accounts.json"), JSON.stringify(initialDoc), "utf8");

    const manager = await AccountManager.create({
      homeDir,
      getConfig: () => DaemonConfigSchema.parse({}),
      autoDiscoverOnStart: false,
    });

    const wsWork = "repo:/Users/dev/work/company-api/.git";
    const wsClient = "repo:/Users/dev/work/client-portal/.git";

    try {
      await manager.setWorkspaceAccountOrder("claude", wsWork, ["a2", "a1", "a3"]);
      await manager.setWorkspaceAccountOrder("claude", wsClient, ["a3", "a2", "a1"]);

      const state = manager.getState();
      expect(state.providers.claude.accounts.map((a) => a.id)).toEqual(["a1", "a2", "a3"]);
      expect(state.providers.claude.workspaceOrders[wsWork]).toEqual(["a2", "a1", "a3"]);
      expect(state.providers.claude.workspaceOrders[wsClient]).toEqual(["a3", "a2", "a1"]);

      // Validation errors
      await expect(
        manager.setWorkspaceAccountOrder("claude", wsWork, ["a2", "a1"]),
      ).rejects.toThrow(AccountValidationError);
      await expect(
        manager.setWorkspaceAccountOrder("claude", wsWork, ["a2", "unknown", "a3"]),
      ).rejects.toThrow(AccountValidationError);

      // Removing a2 removes it from all workspace orders
      await manager.removeAccount("claude", "a2");
      const afterRemove = manager.getState();
      expect(afterRemove.providers.claude.workspaceOrders[wsWork]).toEqual(["a1", "a3"]);
      expect(afterRemove.providers.claude.workspaceOrders[wsClient]).toEqual(["a3", "a1"]);

      // Clearing wsWork returns it to default while keeping wsClient intact
      await manager.clearWorkspaceAccountOrder("claude", wsWork);
      const afterClear = manager.getState();
      expect(afterClear.providers.claude.workspaceOrders[wsWork]).toBeUndefined();
      expect(afterClear.providers.claude.workspaceOrders[wsClient]).toEqual(["a3", "a1"]);
    } finally {
      await manager.dispose();
    }

    // Reopen from disk to confirm persistence
    const reopened = await AccountManager.create({
      homeDir,
      getConfig: () => DaemonConfigSchema.parse({}),
      autoDiscoverOnStart: false,
    });
    try {
      expect(reopened.getState().providers.claude.workspaceOrders[wsWork]).toBeUndefined();
      expect(reopened.getState().providers.claude.workspaceOrders[wsClient]).toEqual(["a3", "a1"]);
    } finally {
      await reopened.dispose();
    }
  });

  it("appends newly discovered accounts to the end of every workspace order", async () => {
    const homeDir = await makeTempDir();
    const rootsHome = await makeTempDir();
    const geminiDir = join(rootsHome, ".gemini");
    await mkdir(geminiDir, { recursive: true });
    await writeFile(
      join(geminiDir, "oauth_creds.json"),
      JSON.stringify({ access_token: "tok", expiry_date: Date.now() + 3600_000 }),
      "utf8",
    );
    await writeFile(
      join(geminiDir, "google_accounts.json"),
      JSON.stringify({ active: "dev@example.com", old: [] }),
      "utf8",
    );

    const wsWork = "repo:/Users/dev/work/company-api/.git";
    const initialDoc = {
      version: 1,
      providers: {
        claude: { provider: "claude", accounts: [] },
        codex: { provider: "codex", accounts: [] },
        gemini: {
          provider: "gemini",
          accounts: [
            ProviderAccountSchema.parse({ ...makeAccount("g1", "Work"), provider: "gemini" }),
            ProviderAccountSchema.parse({ ...makeAccount("g2", "Backup"), provider: "gemini" }),
          ],
          workspaceOrders: {
            [wsWork]: ["g2", "g1"],
          },
        },
      },
      unlinkedDefaultProviders: [],
      pendingOnboardingAccountIds: [],
    };
    await writeFile(join(homeDir, "accounts.json"), JSON.stringify(initialDoc), "utf8");

    const manager = await AccountManager.create({
      homeDir,
      getConfig: () => DaemonConfigSchema.parse({}),
      roots: { homeDir: rootsHome, geminiDir },
      autoDiscoverOnStart: false,
    });
    try {
      await manager.discoverDefaultAccounts(["gemini"]);
      const pool = manager.getState().providers.gemini;
      // Default pool prepends default-gemini, while workspace order appends it at the end
      expect(pool.accounts[0]?.id).toBe("default-gemini");
      expect(pool.workspaceOrders[wsWork]).toEqual(["g2", "g1", "default-gemini"]);
    } finally {
      await manager.dispose();
    }
  });
});

describe("TurnRouter per-workspace account order", () => {
  function makeInMemoryStore(initial: AccountsState): AccountStoreAdapter & {
    setState: (next: AccountsState) => void;
  } {
    let state = initial;
    const listeners = new Set<() => void>();
    return {
      getState: () => state,
      setState: (next) => {
        state = next;
        for (const fn of listeners) fn();
      },
      onStateChange: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      setAccountRuntimeStatus: async (provider, accountId, update) => {
        const pool = state.providers[provider];
        const idx = pool.accounts.findIndex((a) => a.id === accountId);
        const updated = { ...pool.accounts[idx]!, ...update };
        pool.accounts[idx] = updated;
        for (const fn of listeners) fn();
        return updated;
      },
    };
  }

  it("routes and falls back in the workspace's order, and uses default order otherwise", async () => {
    const wsWork = "repo:/Users/dev/work/company-api/.git";
    const store = makeInMemoryStore(
      AccountsStateSchema.parse({
        providers: {
          claude: {
            provider: "claude",
            accounts: [makeAccount("a1", "Personal"), makeAccount("a2", "Work")],
            workspaceOrders: {
              [wsWork]: ["a2", "a1"],
            },
          },
        },
      }),
    );

    const router = new TurnRouter({
      accountStore: store,
      now: () => Date.parse(NOW),
    });

    // 1. Default workspace uses a1 first
    const defaultAttempted: string[] = [];
    const defaultOutcome = await router.executeTurn({
      provider: "claude",
      workspaceKey: "ws-other",
      runAttempt: async ({ account }) => {
        defaultAttempted.push(account.id);
      },
    });
    expect(defaultAttempted).toEqual(["a1"]);
    expect(defaultOutcome.finalAccount?.id).toBe("a1");

    // 2. Custom workspace starts with a2, and on quota_exhausted falls back to a1
    const workAttempted: string[] = [];
    const switches: Array<{ from: string; to: string }> = [];
    const workOutcome = await router.executeTurn({
      provider: "claude",
      workspaceKey: wsWork,
      onAccountSwitch: (ev) => switches.push({ from: ev.fromAccount.id, to: ev.toAccount.id }),
      runAttempt: async ({ account }) => {
        workAttempted.push(account.id);
        if (account.id === "a2") {
          throw new ProviderTurnFailure({
            provider: "claude",
            claude: { rateLimitInfo: { status: "rejected" } },
            message: "rate limit exceeded",
          });
        }
      },
    });
    expect(workAttempted).toEqual(["a2", "a1"]);
    expect(switches).toEqual([{ from: "a2", to: "a1" }]);
    expect(workOutcome.finalAccount?.id).toBe("a1");
  });

  it("pins to #1 enabled account in workspace order when autoFallbackEnabled is false", async () => {
    const wsWork = "repo:/Users/dev/work/company-api/.git";
    const resetAt = "2026-12-25T10:15:00.000Z";
    const store = makeInMemoryStore(
      AccountsStateSchema.parse({
        providers: {
          claude: {
            provider: "claude",
            policy: { autoFallbackEnabled: false, waitOnAllExhaustedEnabled: true },
            accounts: [
              makeAccount("a1", "Personal", { status: "ready" }),
              makeAccount("a2", "Work", { status: "cooldown", cooldownUntil: resetAt }),
            ],
            workspaceOrders: {
              [wsWork]: ["a2", "a1"],
            },
          },
        },
      }),
    );

    let nowMs = Date.parse(NOW);
    const waitedOn: string[] = [];
    const router = new TurnRouter({
      accountStore: store,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
    });

    const attempted: string[] = [];
    const outcome = await router.executeTurn({
      provider: "claude",
      workspaceKey: wsWork,
      onQuotaWaitStarted: (ev) => waitedOn.push(ev.targetAccount.id),
      runAttempt: async ({ account }) => {
        attempted.push(account.id);
      },
    });

    // Even though a1 is ready, workspace order puts a2 first and autoFallback is off -> waits for a2
    expect(waitedOn).toEqual(["a2"]);
    expect(attempted).toEqual(["a2"]);
    expect(outcome.finalAccount?.id).toBe("a2");
  });

  it("prioritizes earliest weekly reset when enabled, falls back to next earliest on 5h limit, and respects custom workspace order", async () => {
    const nowMs = Date.parse(NOW);
    const hour = 3_600_000;
    const day = 24 * hour;
    const wsCustom = "repo:/Users/dev/work/pinned/.git";
    const store = makeInMemoryStore(
      AccountsStateSchema.parse({
        providers: {
          antigravity: {
            provider: "antigravity",
            policy: {
              autoFallbackEnabled: true,
              waitOnAllExhaustedEnabled: true,
              prioritizeEarliestWeeklyReset: true,
            },
            accounts: [
              { ...makeAccount("def", "Antigravity Default"), provider: "antigravity" },
              { ...makeAccount("soon", "Soon"), provider: "antigravity" },
              { ...makeAccount("later", "Later"), provider: "antigravity" },
            ],
            workspaceOrders: {
              [wsCustom]: ["def", "soon", "later"],
            },
          },
        },
      }),
    );

    const weekly = new Map([
      ["def", [{ periodMinutes: 10080, resetsAt: nowMs + 3 * day + 11 * hour, remaining: 49 }]],
      ["soon", [{ periodMinutes: 10080, resetsAt: nowMs + day + 4 * hour, remaining: 100 }]],
      ["later", [{ periodMinutes: 10080, resetsAt: nowMs + 3 * day + 9 * hour, remaining: 100 }]],
    ]);

    const router = new TurnRouter({
      accountStore: store,
      now: () => nowMs,
      getWeeklyWindows: () => weekly,
    });

    // 1. Default workspace picks soon first (1d 4h); when soon hits 5h limit, falls back to later (3d 9h), not def (3d 11h).
    const attempted: string[] = [];
    const outcome = await router.executeTurn({
      provider: "antigravity",
      workspaceKey: "ws-default",
      runAttempt: async ({ account }) => {
        attempted.push(account.id);
        if (account.id === "soon") {
          throw new ProviderTurnFailure({
            provider: "antigravity",
            message: "Individual quota reached. Resets in 4h55m.",
          });
        }
      },
    });
    expect(attempted).toEqual(["soon", "later"]);
    expect(outcome.finalAccount?.id).toBe("later");

    // 2. Custom workspace order overrides prioritizeEarliestWeeklyReset -> picks def first.
    const customAttempted: string[] = [];
    const customOutcome = await router.executeTurn({
      provider: "antigravity",
      workspaceKey: wsCustom,
      runAttempt: async ({ account }) => {
        customAttempted.push(account.id);
      },
    });
    expect(customAttempted).toEqual(["def"]);
    expect(customOutcome.finalAccount?.id).toBe("def");
  });
});

describe("Daemon HTTP API for workspace account orders", () => {
  it("supports PUT and DELETE /api/accounts/:provider/workspace-orders and rejects invalid input", async () => {
    const homeDir = await makeTempDir();
    const initialDoc = {
      version: 1,
      providers: {
        claude: {
          provider: "claude",
          accounts: [makeAccount("a1", "Personal"), makeAccount("a2", "Work")],
        },
        codex: { provider: "codex", accounts: [] },
        gemini: { provider: "gemini", accounts: [] },
      },
      unlinkedDefaultProviders: [],
      pendingOnboardingAccountIds: [],
    };
    await writeFile(join(homeDir, "accounts.json"), JSON.stringify(initialDoc), "utf8");

    const emptyRoots = await makeTempDir();
    const daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0 },
      accountRoots: {
        homeDir: emptyRoots,
        claudeDir: join(emptyRoots, ".claude"),
        codexDir: join(emptyRoots, ".codex"),
        geminiDir: join(emptyRoots, ".gemini"),
      },
    });
    const baseUrl = `http://${daemon.host}:${daemon.port}`;
    const wsKey = "repo:/Users/dev/work/company-api/.git";
    try {
      // PUT valid workspace order
      const putRes = await fetch(`${baseUrl}/api/accounts/claude/workspace-orders`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceKey: wsKey, accountIds: ["a2", "a1"] }),
      });
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as { accounts: AccountsState };
      expect(putJson.accounts.providers.claude.workspaceOrders[wsKey]).toEqual(["a2", "a1"]);
      expect(putJson.accounts.providers.claude.accounts.map((a) => a.id)).toEqual(["a1", "a2"]);

      // PUT invalid (incomplete list) -> 400
      const badRes = await fetch(`${baseUrl}/api/accounts/claude/workspace-orders`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceKey: wsKey, accountIds: ["a2"] }),
      });
      expect(badRes.status).toBe(400);

      // DELETE clears workspace order
      const delRes = await fetch(
        `${baseUrl}/api/accounts/claude/workspace-orders?workspaceKey=${encodeURIComponent(wsKey)}`,
        { method: "DELETE" },
      );
      expect(delRes.status).toBe(200);
      const delJson = (await delRes.json()) as { accounts: AccountsState };
      expect(delJson.accounts.providers.claude.workspaceOrders[wsKey]).toBeUndefined();
    } finally {
      await daemon.close();
    }
  });
});
