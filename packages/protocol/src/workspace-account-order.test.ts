import { describe, expect, it } from "vitest";
import {
  AccountsStateSchema,
  ProviderAccountPolicySchema,
  ProviderAccountsPoolSchema,
  SetWorkspaceAccountOrderRequestSchema,
  UpdateProviderAccountPolicyPatchSchema,
  accountOrderScopeId,
  extractAccountWeeklyReset,
  providerSupportsWeeklyReset,
  resolveProviderAccountOrder,
  type ProviderAccount,
} from "./index.js";

const NOW = "2026-12-25T10:00:00.000Z";

function makeAccount(id: string, label: string): ProviderAccount {
  return {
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
  };
}

describe("workspace account order protocol", () => {
  it("defaults workspaceOrders to empty object for pre-change saved states", () => {
    const legacy = AccountsStateSchema.parse({
      version: 3,
      providers: {
        claude: {
          provider: "claude",
          accounts: [makeAccount("default-claude", "Personal")],
        },
        codex: { provider: "codex", accounts: [] },
        gemini: { provider: "gemini", accounts: [] },
      },
    });
    expect(legacy.providers.claude.workspaceOrders).toEqual({});
    expect(legacy.providers.codex.workspaceOrders).toEqual({});
  });

  it("rejects duplicate account IDs in a workspaceOrders entry", () => {
    const parsed = ProviderAccountsPoolSchema.safeParse({
      provider: "claude",
      accounts: [makeAccount("a1", "One"), makeAccount("a2", "Two")],
      workspaceOrders: {
        "repo:/Users/dev/app/.git": ["a1", "a1"],
      },
    });
    expect(parsed.success).toBe(false);
  });

  it("validates SetWorkspaceAccountOrderRequestSchema", () => {
    expect(
      SetWorkspaceAccountOrderRequestSchema.safeParse({
        workspaceKey: "repo:/Users/dev/app/.git",
        accountIds: ["a2", "a1"],
      }).success,
    ).toBe(true);
    expect(
      SetWorkspaceAccountOrderRequestSchema.safeParse({
        workspaceKey: "   ",
        accountIds: ["a1"],
      }).success,
    ).toBe(false);
    expect(
      SetWorkspaceAccountOrderRequestSchema.safeParse({
        workspaceKey: "ws-1",
        accountIds: ["a1", "a1"],
      }).success,
    ).toBe(false);
  });

  it("derives a shared scope ID for git repositories and worktrees, and workspace ID for plain folders", () => {
    const commonDir = "/Users/dev/work/company-api/.git";
    const mainRepo = {
      id: "ws-main",
      git: { repositoryId: commonDir, repository: "company-api", branch: "main", root: true, linked: false },
    };
    const worktree = {
      id: "ws-wt-1",
      git: { repositoryId: commonDir, repository: "company-api", branch: "feat/x", root: true, linked: true },
      worktree: { commonDir, base: "main", baseCommit: "abc1234" },
    };
    const managedWithoutGit = {
      id: "ws-wt-2",
      worktree: { commonDir, base: "main", baseCommit: "abc1234" },
    };
    const plainFolder = { id: "ws-notes" };

    expect(accountOrderScopeId(mainRepo)).toBe(`repo:${commonDir}`);
    expect(accountOrderScopeId(worktree)).toBe(`repo:${commonDir}`);
    expect(accountOrderScopeId(managedWithoutGit)).toBe(`repo:${commonDir}`);
    expect(accountOrderScopeId(plainFolder)).toBe("ws-notes");
  });

  it("resolves workspace order, falls back to default, appends new accounts, and drops removed ones", () => {
    const a1 = makeAccount("a1", "Personal");
    const a2 = makeAccount("a2", "Work");
    const a3 = makeAccount("a3", "Later");
    const pool = ProviderAccountsPoolSchema.parse({
      provider: "claude",
      accounts: [a1, a2, a3],
      workspaceOrders: {
        "repo:/Users/dev/work/.git": ["a2", "removed-id", "a1"],
      },
    });

    const fallback = resolveProviderAccountOrder(pool, "ws-other");
    expect(fallback.isCustom).toBe(false);
    expect(fallback.accounts.map((a) => a.id)).toEqual(["a1", "a2", "a3"]);

    const custom = resolveProviderAccountOrder(pool, "repo:/Users/dev/work/.git");
    expect(custom.isCustom).toBe(true);
    expect(custom.accounts.map((a) => a.id)).toEqual(["a2", "a1", "a3"]);

    const noKey = resolveProviderAccountOrder(pool, null);
    expect(noKey.isCustom).toBe(false);
    expect(noKey.accounts.map((a) => a.id)).toEqual(["a1", "a2", "a3"]);
  });

  it("defaults prioritizeEarliestWeeklyReset to false and validates policy patch", () => {
    expect(ProviderAccountPolicySchema.parse({}).prioritizeEarliestWeeklyReset).toBe(false);
    expect(
      UpdateProviderAccountPolicyPatchSchema.parse({ prioritizeEarliestWeeklyReset: true }),
    ).toEqual({ prioritizeEarliestWeeklyReset: true });
    expect(providerSupportsWeeklyReset("antigravity")).toBe(true);
    expect(providerSupportsWeeklyReset("claude")).toBe(true);
    expect(providerSupportsWeeklyReset("codex")).toBe(true);
    expect(providerSupportsWeeklyReset("gemini")).toBe(false);
  });

  it("orders by earliest weekly reset across models, places unknown after known, and deprioritizes 0% exhausted", () => {
    const nowMs = Date.parse(NOW);
    const hour = 3_600_000;
    const day = 24 * hour;
    const makeAgy = (id: string, label: string): ProviderAccount => ({
      ...makeAccount(id, label),
      provider: "antigravity",
    });
    const def = makeAgy("def", "Antigravity Default");
    const soon = makeAgy("soon", "Soon");
    const later = makeAgy("later", "Later");
    const unknown = makeAgy("unk", "Unknown");
    const empty = makeAgy("empty", "Empty");

    const pool = ProviderAccountsPoolSchema.parse({
      provider: "antigravity",
      policy: { prioritizeEarliestWeeklyReset: true },
      accounts: [def, soon, later, unknown, empty],
    });

    const weekly = new Map([
      [
        "def",
        [
          { periodMinutes: 10080, resetsAt: nowMs + 3 * day + 11 * hour, remaining: 49 },
          { periodMinutes: 300, resetsAt: nowMs + 4 * hour, remaining: 100 },
          { periodMinutes: 10080, resetsAt: null, remaining: 100 },
        ],
      ],
      [
        "soon",
        [
          { periodMinutes: 10080, resetsAt: nowMs + day + 4 * hour, remaining: 100 },
          { periodMinutes: 300, resetsAt: nowMs + 5 * hour, remaining: 100 },
        ],
      ],
      [
        "later",
        [{ periodMinutes: 10080, resetsAt: nowMs + 3 * day + 9 * hour, remaining: 100 }],
      ],
      ["unk", [{ periodMinutes: 10080, resetsAt: null, remaining: 100 }]],
      ["empty", [{ periodMinutes: 10080, resetsAt: nowMs + 3 * hour, remaining: 0 }]],
    ]);

    const resolved = resolveProviderAccountOrder(pool, "ws-default", {
      weeklyWindowsByAccountId: weekly,
      nowMs,
    });
    expect(resolved.isCustom).toBe(false);
    expect(resolved.orderedByWeeklyReset).toBe(true);
    expect(resolved.overridesWeeklyReset).toBe(false);
    // Known >0% earliest first (soon, later, def), then unknown (unk), then 0% exhausted (empty).
    expect(resolved.accounts.map((a) => a.id)).toEqual(["soon", "later", "def", "unk", "empty"]);

    // Once empty's reset time elapses, it is no longer treated as exhausted.
    const afterReset = extractAccountWeeklyReset(weekly.get("empty")!, nowMs + 4 * hour);
    expect(afterReset).toEqual({ resetsAt: null, exhausted: false });
  });

  it("lets workspace custom order override prioritizeEarliestWeeklyReset and flags overridesWeeklyReset", () => {
    const nowMs = Date.parse(NOW);
    const day = 86_400_000;
    const def = { ...makeAccount("def", "Default"), provider: "antigravity" as const };
    const soon = { ...makeAccount("soon", "Soon"), provider: "antigravity" as const };
    const pool = ProviderAccountsPoolSchema.parse({
      provider: "antigravity",
      policy: { prioritizeEarliestWeeklyReset: true },
      accounts: [def, soon],
      workspaceOrders: {
        "repo:/Users/dev/work/.git": ["def", "soon"],
      },
    });
    const weekly = new Map([
      ["def", [{ periodMinutes: 10080, resetsAt: nowMs + 3 * day, remaining: 50 }]],
      ["soon", [{ periodMinutes: 10080, resetsAt: nowMs + day, remaining: 100 }]],
    ]);

    const custom = resolveProviderAccountOrder(pool, "repo:/Users/dev/work/.git", {
      weeklyWindowsByAccountId: weekly,
      nowMs,
    });
    expect(custom.isCustom).toBe(true);
    expect(custom.orderedByWeeklyReset).toBe(false);
    expect(custom.overridesWeeklyReset).toBe(true);
    expect(custom.accounts.map((a) => a.id)).toEqual(["def", "soon"]);
  });

  it("ignores prioritizeEarliestWeeklyReset for gemini which has no weekly quota", () => {
    const nowMs = Date.parse(NOW);
    const day = 86_400_000;
    const g1 = { ...makeAccount("g1", "G1"), provider: "gemini" as const };
    const g2 = { ...makeAccount("g2", "G2"), provider: "gemini" as const };
    const pool = ProviderAccountsPoolSchema.parse({
      provider: "gemini",
      policy: { prioritizeEarliestWeeklyReset: true },
      accounts: [g1, g2],
    });
    const weekly = new Map([
      ["g1", [{ periodMinutes: 10080, resetsAt: nowMs + 3 * day, remaining: 50 }]],
      ["g2", [{ periodMinutes: 10080, resetsAt: nowMs + day, remaining: 100 }]],
    ]);
    const resolved = resolveProviderAccountOrder(pool, null, {
      weeklyWindowsByAccountId: weekly,
      nowMs,
    });
    expect(resolved.orderedByWeeklyReset).toBe(false);
    expect(resolved.accounts.map((a) => a.id)).toEqual(["g1", "g2"]);
  });
});
