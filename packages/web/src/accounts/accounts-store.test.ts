import { describe, expect, it, vi } from "vitest";
import type { AccountOnboardingSession, AccountsState, ProviderAccount } from "@gomsoon/protocol";
import { createEmptyAccountsState } from "./accounts-state";
import { createAccountsStore, type AccountsApi } from "./accounts-store";

function makeAccount(id: string, overrides: Partial<ProviderAccount> = {}): ProviderAccount {
  return {
    id,
    provider: "claude",
    label: id,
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

function makeState(version: number, ids: string[]): AccountsState {
  const base = createEmptyAccountsState();
  base.providers.claude.accounts = ids.map((id) => makeAccount(id));
  return { ...base, version };
}

function makeSession(overrides: Partial<AccountOnboardingSession> = {}): AccountOnboardingSession {
  return {
    sessionId: "s1",
    accountId: "new",
    provider: "claude",
    label: "New",
    mode: "browser",
    isReauth: false,
    status: "awaiting_user",
    authUrl: null,
    deviceCode: null,
    awaitingCodeInput: false,
    promptMessage: null,
    signInCommand: null,
    error: null,
    startedAt: "2026-12-23T09:59:00.000Z",
    expiresAt: "2026-12-23T10:04:00.000Z",
    updatedAt: "2026-12-23T09:59:00.000Z",
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(api: Partial<AccountsApi>, ids = ["a1", "a2", "a3"]) {
  const store = createAccountsStore(api as AccountsApi);
  store.receiveHello({ accounts: makeState(5, ids), onboardingSessions: [] });
  const claudeIds = () =>
    store.getSnapshot().accounts.providers.claude.accounts.map((account) => account.id);
  return { store, claudeIds };
}

describe("accounts store", () => {
  it("refreshes model discovery on Antigravity login changes, ignoring unrelated broadcasts", () => {
    const { store } = setup({});
    const key = () => store.getAgyCatalogKey();
    const initial = key();
    store.receiveAccounts(makeState(6, ["a2"]));
    expect(key()).toBe(initial);
    const connected = makeState(7, ["a2"]);
    connected.providers.antigravity.accounts.push(makeAccount("backup", { provider: "antigravity" }));
    store.receiveAccounts(connected);
    expect(key()).not.toBe(initial);
    store.receiveAccounts(makeState(8, ["a2"]));
    expect(key()).toBe(initial);
  });

  it("shows a reorder immediately and restores the daemon order when the request fails", async () => {
    const request = deferred<AccountsState>();
    const { store, claudeIds } = setup({ reorderAccounts: () => request.promise });

    const done = store.reorder("claude", ["a3", "a1", "a2"]);
    expect(claudeIds()).toEqual(["a3", "a1", "a2"]);

    request.reject(new Error("restricted to local loopback clients"));
    expect(await done).toBe(false);
    expect(claudeIds()).toEqual(["a1", "a2", "a3"]);
    expect(store.getSnapshot().error).toBe("restricted to local loopback clients");
  });

  it("reflects another client's reorder and ignores older broadcasts", () => {
    const { store, claudeIds } = setup({});
    store.receiveAccounts(makeState(6, ["a2", "a1", "a3"]));
    expect(claudeIds()).toEqual(["a2", "a1", "a3"]);
    store.receiveAccounts(makeState(5, ["a1", "a2", "a3"]));
    expect(claudeIds()).toEqual(["a2", "a1", "a3"]);
  });

  it("keeps a pending edit visible across broadcasts and sends edits in click order", async () => {
    const first = deferred<AccountsState>();
    const updatePolicy = vi
      .fn<AccountsApi["updatePolicy"]>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(makeState(8, ["a1"]));
    const { store } = setup({ updatePolicy });
    const policy = () => store.getSnapshot().accounts.providers.claude.policy;

    const off = store.updatePolicy("claude", { autoFallbackEnabled: false });
    const on = store.updatePolicy("claude", { autoFallbackEnabled: true });
    await Promise.resolve();
    expect(updatePolicy).toHaveBeenCalledTimes(1);

    const afterFirst = makeState(7, ["a1"]);
    afterFirst.providers.claude.policy.autoFallbackEnabled = false;
    store.receiveAccounts(afterFirst);
    expect(policy().autoFallbackEnabled).toBe(true);

    first.resolve(afterFirst);
    await Promise.all([off, on]);
    expect(updatePolicy.mock.calls.map((call) => call[1].autoFallbackEnabled)).toEqual([
      false,
      true,
    ]);
    expect(policy().autoFallbackEnabled).toBe(true);
  });

  it("keeps an earlier edit's error when a queued edit succeeds after it", async () => {
    const updateAccount = vi
      .fn<AccountsApi["updateAccount"]>()
      .mockRejectedValueOnce(new Error("rename failed"))
      .mockResolvedValueOnce(makeAccount("a2", { enabled: false }));
    const { store } = setup({ updateAccount });
    await Promise.all([
      store.updateAccount("claude", "a1", { label: "New name" }),
      store.updateAccount("claude", "a2", { enabled: false }),
    ]);
    const { accounts, error } = store.getSnapshot();
    expect(error).toBe("rename failed");
    expect(accounts.providers.claude.accounts[0]?.label).toBe("a1");
    expect(accounts.providers.claude.accounts[1]?.enabled).toBe(false);
  });

  it("sends the daemon a complete order when an account was added during the drag", async () => {
    const reorderAccounts = vi
      .fn<AccountsApi["reorderAccounts"]>()
      .mockResolvedValue(makeState(7, ["a2", "a1", "a3", "a4"]));
    const { store } = setup({ reorderAccounts });
    store.receiveAccounts(makeState(6, ["a1", "a2", "a3", "a4"]));
    await store.reorder("claude", ["a2", "a1", "a3"]);
    expect(reorderAccounts).toHaveBeenCalledWith("claude", ["a2", "a1", "a3", "a4"]);
  });

  it("keeps an account listed as removing until the daemon confirms", async () => {
    const request = deferred<Awaited<ReturnType<AccountsApi["removeAccount"]>>>();
    const { store, claudeIds } = setup({ removeAccount: () => request.promise });
    const done = store.remove("claude", "a2");
    expect(claudeIds()).toContain("a2");
    expect(store.getSnapshot().removingAccountIds.has("a2")).toBe(true);

    request.resolve({
      removed: true,
      kind: "isolated",
      logoutAttempted: true,
      logoutError: "network down",
    });
    expect(await done).toBe(true);
    expect(claudeIds()).toEqual(["a1", "a3"]);
    expect(store.getSnapshot().removingAccountIds.size).toBe(0);
    expect(store.getSnapshot().notice).toContain("network down");
  });

  it("does not let a slow start response overwrite newer sign-in progress", async () => {
    const request = deferred<AccountOnboardingSession>();
    const { store } = setup({ startOnboarding: () => request.promise });
    const done = store.startOnboarding({ provider: "claude", mode: "browser" });
    store.receiveSession(
      makeSession({ authUrl: "https://claude.ai/oauth", updatedAt: "2026-12-23T09:59:01.000Z" }),
    );
    request.resolve(makeSession({ status: "pending" }));
    await done;
    expect(store.getSnapshot().onboardingSessions[0]?.authUrl).toBe("https://claude.ai/oauth");
  });

  it("keeps a dismissed failed sign-in hidden after a reconnect", () => {
    const { store } = setup({});
    const failed = makeSession({ status: "failed", error: "Denied" });
    const failedAgain = makeSession({ ...failed, sessionId: "s2" });
    store.receiveSession(failed);
    store.receiveSession(failedAgain);
    store.dismissSession("s2");
    store.receiveHello({
      accounts: makeState(5, ["a1"]),
      onboardingSessions: [failed, failedAgain],
    });
    expect(store.getSnapshot().onboardingSessions).toEqual([]);
  });

  it("applies retry, re-auth, code input, cancel, and scan responses", async () => {
    const api = {
      resetCooldown: vi.fn().mockResolvedValue(makeAccount("a1", { label: "Recovered" })),
      startReauth: vi.fn().mockResolvedValue(makeSession({ accountId: "a2", isReauth: true })),
      submitOnboardingInput: vi.fn().mockResolvedValue(makeSession({ status: "verifying" })),
      cancelOnboarding: vi.fn().mockResolvedValue(makeSession({ status: "cancelled" })),
      discoverDefaultAccounts: vi.fn().mockResolvedValue(makeState(5, ["a1"])),
    };
    const { store } = setup(api);
    const sessionStatus = () => store.getSnapshot().onboardingSessions[0]?.status;

    await store.retryCooldown("claude", "a1");
    expect(api.resetCooldown).toHaveBeenCalledWith("claude", "a1");
    expect(store.getSnapshot().accounts.providers.claude.accounts[0]?.label).toBe("Recovered");

    await store.startReauth("claude", "a2");
    expect(api.startReauth).toHaveBeenCalledWith("claude", "a2");
    expect(sessionStatus()).toBe("awaiting_user");
    await store.submitOnboardingInput("s1", "code");
    expect(api.submitOnboardingInput).toHaveBeenCalledWith("s1", "code");
    expect(sessionStatus()).toBe("verifying");
    await store.cancelOnboarding("s1");
    expect(sessionStatus()).toBe("cancelled");

    await store.discoverDefault("claude");
    expect(store.getSnapshot().notice).toContain("No signed-in default CLI account");
  });

  it("stays unhydrated on a failed load and clears that error once hello arrives", async () => {
    const store = createAccountsStore({
      fetchAccounts: () => Promise.reject(new Error("forbidden")),
    } as unknown as AccountsApi);
    await store.load();
    expect(store.getSnapshot()).toMatchObject({ hydrated: false, error: "forbidden" });
    store.receiveHello({ accounts: makeState(1, ["a1"]), onboardingSessions: [] });
    expect(store.getSnapshot()).toMatchObject({ hydrated: true, error: null });
  });
});
