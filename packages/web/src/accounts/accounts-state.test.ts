import { describe, expect, it } from "vitest";
import type { AccountOnboardingSession, AccountsState, ProviderAccount } from "@gomsoon/protocol";
import {
  applyAccountPatch,
  applyAccountUpdate,
  applyIncomingAccountsState,
  applyPolicyPatch,
  createEmptyAccountsState,
  deriveAccountBadge,
  deriveActiveAccountId,
  formatRemainingCooldown,
  getFailedOnboardingSession,
  listActiveOnboardingSessions,
  removeAccount,
  reorderAccounts,
  upsertOnboardingSession,
} from "./accounts-state";

const NOW = Date.parse("2026-12-23T10:00:00.000Z");

function makeAccount(overrides: Partial<ProviderAccount> & { id: string }): ProviderAccount {
  return {
    provider: "claude",
    label: overrides.id,
    kind: "isolated",
    enabled: true,
    status: "ready",
    cooldownUntil: null,
    lastError: null,
    accountHint: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-23T09:00:00.000Z",
    ...overrides,
  };
}

function makeState(claudeAccounts: ProviderAccount[], version = 1): AccountsState {
  const base = createEmptyAccountsState();
  return {
    ...base,
    version,
    providers: {
      ...base.providers,
      claude: {
        ...base.providers.claude,
        accounts: claudeAccounts,
      },
    },
  };
}

describe("accounts-state derivation and mutations", () => {
  it("derives Active badge for the highest-priority enabled ready account", () => {
    const accounts: ProviderAccount[] = [
      makeAccount({ id: "a1", enabled: false, status: "ready" }),
      makeAccount({
        id: "a2",
        enabled: true,
        status: "cooldown",
        cooldownUntil: "2026-12-23T10:30:00.000Z",
      }),
      makeAccount({ id: "a3", enabled: true, status: "reauth_required" }),
      makeAccount({ id: "a4", enabled: true, status: "ready" }),
      makeAccount({ id: "a5", enabled: true, status: "ready" }),
    ];

    const activeId = deriveActiveAccountId(accounts, NOW);
    expect(activeId).toBe("a4");

    expect(deriveAccountBadge(accounts[0]!, activeId, NOW)).toBe("disabled");
    expect(deriveAccountBadge(accounts[1]!, activeId, NOW)).toBe("cooldown");
    expect(deriveAccountBadge(accounts[2]!, activeId, NOW)).toBe("reauth_required");
    expect(deriveAccountBadge(accounts[3]!, activeId, NOW)).toBe("active");
    expect(deriveAccountBadge(accounts[4]!, activeId, NOW)).toBe("ready");
  });

  it("treats an expired cooldown account as effectively ready and eligible for Active", () => {
    const accounts: ProviderAccount[] = [
      makeAccount({
        id: "a1",
        enabled: true,
        status: "cooldown",
        cooldownUntil: "2026-12-23T09:59:59.000Z",
      }),
      makeAccount({ id: "a2", enabled: true, status: "ready" }),
    ];

    const activeId = deriveActiveAccountId(accounts, NOW);
    expect(activeId).toBe("a1");
    expect(deriveAccountBadge(accounts[0]!, activeId, NOW)).toBe("active");
    expect(deriveAccountBadge(accounts[1]!, activeId, NOW)).toBe("ready");
  });

  it("has no Active account when auto-fallback is off and priority #1 cannot run", () => {
    const accounts: ProviderAccount[] = [
      makeAccount({ id: "off", enabled: false }),
      makeAccount({ id: "a1", status: "cooldown", cooldownUntil: "2026-12-23T10:30:00.000Z" }),
      makeAccount({ id: "a2" }),
    ];
    expect(deriveActiveAccountId(accounts, NOW, true)).toBe("a2");
    expect(deriveActiveAccountId(accounts, NOW, false)).toBeNull();
    expect(deriveAccountBadge(accounts[2]!, null, NOW)).toBe("ready");
  });

  it("treats a cooldown without an end time as over, like the daemon's router", () => {
    const account = makeAccount({ id: "a1", status: "cooldown", cooldownUntil: null });
    expect(deriveActiveAccountId([account], NOW)).toBe("a1");
  });

  it("formats remaining cooldown durations cleanly", () => {
    expect(formatRemainingCooldown("2026-12-23T10:00:45.000Z", NOW)).toBe("45s");
    expect(formatRemainingCooldown("2026-12-23T10:12:05.000Z", NOW)).toBe("12m 05s");
    expect(formatRemainingCooldown("2026-12-23T11:25:00.000Z", NOW)).toBe("1h 25m");
    expect(formatRemainingCooldown("2026-12-23T09:59:00.000Z", NOW)).toBe("ready");
  });

  it("enforces monotonic versions unless force is true", () => {
    const v5 = makeState([makeAccount({ id: "a1" })], 5);
    const v3 = makeState([makeAccount({ id: "old" })], 3);
    const v6 = makeState([makeAccount({ id: "new" })], 6);

    expect(applyIncomingAccountsState(v5, v3)).toBe(v5);
    expect(applyIncomingAccountsState(v5, v6)).toBe(v6);
    expect(applyIncomingAccountsState(v5, v3, { force: true })).toBe(v3);
  });

  it("reorders accounts optimistically while preserving all entries", () => {
    const state = makeState([
      makeAccount({ id: "a1" }),
      makeAccount({ id: "a2" }),
      makeAccount({ id: "a3" }),
    ]);

    const next = reorderAccounts(state, "claude", ["a3", "a1", "a2"]);
    expect(next.providers.claude.accounts.map((a) => a.id)).toEqual(["a3", "a1", "a2"]);

    const partial = reorderAccounts(state, "claude", ["a3", "gone", "a1"]);
    expect(partial.providers.claude.accounts.map((a) => a.id)).toEqual(["a3", "a1", "a2"]);
  });

  it("applies per-vendor policy toggle mutations independently per provider", () => {
    const state = createEmptyAccountsState();
    const next = applyPolicyPatch(state, "codex", {
      autoFallbackEnabled: false,
    });
    expect(next.providers.codex.policy.autoFallbackEnabled).toBe(false);
    expect(next.providers.codex.policy.waitOnAllExhaustedEnabled).toBe(true);
    expect(next.providers.claude.policy.autoFallbackEnabled).toBe(true);
  });

  it("applies alias rename, enable toggle, runtime update, and account removal", () => {
    const state = makeState([makeAccount({ id: "a1", label: "Old" }), makeAccount({ id: "a2" })]);

    const renamed = applyAccountPatch(state, "claude", "a1", {
      label: "Personal Max",
      enabled: false,
    });
    expect(renamed.providers.claude.accounts[0]?.label).toBe("Personal Max");
    expect(renamed.providers.claude.accounts[0]?.enabled).toBe(false);

    const updated = applyAccountUpdate(renamed, {
      ...renamed.providers.claude.accounts[0]!,
      status: "ready",
      cooldownUntil: null,
    });
    expect(updated.providers.claude.accounts[0]?.status).toBe("ready");

    const stale = applyAccountUpdate(updated, {
      ...updated.providers.claude.accounts[0]!,
      label: "Stale",
      updatedAt: "2026-12-23T08:00:00.000Z",
    });
    expect(stale.providers.claude.accounts[0]?.label).toBe("Personal Max");

    const removed = removeAccount(updated, "claude", "a1");
    expect(removed.providers.claude.accounts.map((a) => a.id)).toEqual(["a2"]);
  });

  it("upserts onboarding sessions and selects the active non-terminal session per provider", () => {
    const baseSession: AccountOnboardingSession = {
      sessionId: "s1",
      accountId: "acc1",
      provider: "codex",
      label: "Codex Work",
      mode: "device_auth",
      isReauth: false,
      status: "awaiting_user",
      authUrl: "https://auth.openai.com/codex/device",
      deviceCode: "ABCD-1234",
      awaitingCodeInput: false,
      promptMessage: "Enter device code",
      signInCommand: null,
      error: null,
      startedAt: "2026-12-23T09:59:00.000Z",
      expiresAt: "2026-12-23T10:04:00.000Z",
      updatedAt: "2026-12-23T09:59:10.000Z",
    };

    const list1 = upsertOnboardingSession([], baseSession);
    expect(listActiveOnboardingSessions(list1, "codex")[0]?.deviceCode).toBe("ABCD-1234");
    expect(listActiveOnboardingSessions(list1, "claude")).toEqual([]);

    const list2 = upsertOnboardingSession(list1, { ...baseSession, status: "succeeded" });
    expect(listActiveOnboardingSessions(list2, "codex")).toEqual([]);

    // A late HTTP copy of the pending session must not reopen the finished one.
    const list3 = upsertOnboardingSession(list2, { ...baseSession, status: "pending" });
    expect(listActiveOnboardingSessions(list3, "codex")).toEqual([]);
  });

  it("reports a failed sign-in until a newer attempt supersedes it", () => {
    const failed: AccountOnboardingSession = {
      sessionId: "s1",
      accountId: "acc1",
      provider: "codex",
      label: "Codex Work",
      mode: "browser",
      isReauth: false,
      status: "timed_out",
      authUrl: null,
      deviceCode: null,
      awaitingCodeInput: false,
      promptMessage: null,
      signInCommand: null,
      error: "Timed out",
      startedAt: "2026-12-23T09:50:00.000Z",
      expiresAt: "2026-12-23T09:55:00.000Z",
      updatedAt: "2026-12-23T09:55:00.000Z",
    };
    expect(getFailedOnboardingSession([failed], "codex")?.error).toBe("Timed out");
    expect(getFailedOnboardingSession([failed], "claude")).toBeNull();

    const retry: AccountOnboardingSession = {
      ...failed,
      sessionId: "s2",
      status: "awaiting_user",
      startedAt: "2026-12-23T09:56:00.000Z",
    };
    expect(getFailedOnboardingSession([failed, retry], "codex")).toBeNull();
  });
});
