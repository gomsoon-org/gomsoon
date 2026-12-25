import { describe, expect, it } from "vitest";
import {
  AccountsStateSchema,
  ProviderAccountsPoolSchema,
  SetWorkspaceAccountOrderRequestSchema,
  accountOrderScopeId,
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
});
