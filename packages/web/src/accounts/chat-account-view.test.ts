import { describe, expect, it, vi } from "vitest";
import {
  AccountsStateSchema,
  ChatMessageSchema,
  ChatSessionStateSchema,
  type AccountSwitchedNotice,
  type ChatSessionState,
  type ProviderAccount,
} from "@gomsoon/protocol";
import {
  describeAccountSwitch,
  describeHeaderAccount,
  groupSwitchesByMessage,
  retryAccount,
} from "./chat-account-view";

const NOW = Date.parse("2026-12-23T10:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

function pool(
  accounts: Array<Partial<ProviderAccount> & { id: string }>,
  policy: { autoFallbackEnabled?: boolean } = {},
) {
  return AccountsStateSchema.parse({
    providers: {
      claude: {
        provider: "claude",
        policy,
        accounts: accounts.map((account) => ({
          provider: "claude",
          label: account.id,
          kind: "isolated",
          createdAt: at(-60),
          updatedAt: at(-60),
          ...account,
        })),
      },
    },
  }).providers.claude;
}

function session(overrides: Partial<ChatSessionState> = {}): ChatSessionState {
  return ChatSessionStateSchema.parse({
    sessionId: "s1",
    workspaceId: "w1",
    provider: "claude",
    title: "Chat",
    cwd: "/repo",
    updatedAt: at(0),
    ...overrides,
  });
}

const switchAt = (id: string, minutes: number, overrides: Partial<AccountSwitchedNotice> = {}) => ({
  id,
  turnId: "t1",
  provider: "claude" as const,
  fromAccountId: "a",
  fromAccountLabel: "Personal",
  toAccountId: "b",
  toAccountLabel: "Work",
  reason: "quota_exhausted" as const,
  continuityMode: "native_resume" as const,
  timestamp: at(minutes),
  ...overrides,
});

describe("describeHeaderAccount", () => {
  it("shows the account the next turn would use while the chat is idle", () => {
    const accounts = pool([
      { id: "a", status: "cooldown", cooldownUntil: at(30) },
      { id: "b", label: "Work" },
    ]);
    expect(describeHeaderAccount(session({ activeAccountId: "a" }), accounts, NOW)).toEqual({
      kind: "active",
      accountId: "b",
      label: "Work",
    });
  });

  it("keeps showing the running account after the order changes in the middle of a turn", () => {
    const accounts = pool([{ id: "a" }, { id: "b", label: "Work" }]);
    const running = session({ status: "running", activeAccountId: "b" });
    expect(describeHeaderAccount(running, accounts, NOW)).toMatchObject({
      kind: "active",
      accountId: "b",
    });
  });

  it("shows the wait target with its current name and the resume time", () => {
    const accounts = pool([
      { id: "a", status: "cooldown", cooldownUntil: at(90) },
      { id: "b", label: "Renamed", status: "cooldown", cooldownUntil: at(42) },
    ]);
    const waiting = session({
      status: "waiting_for_quota",
      quotaWait: {
        waitToken: "w",
        turnId: "t1",
        provider: "claude",
        targetAccountId: "b",
        targetAccountLabel: "Work",
        resumeAt: at(42),
        startedAt: at(0),
      },
    });
    expect(describeHeaderAccount(waiting, accounts, NOW)).toEqual({
      kind: "waiting",
      accountId: "b",
      label: "Renamed",
      until: at(42),
    });
  });

  it("shows the earliest usable account when an idle chat has none ready", () => {
    const accounts = pool([
      { id: "a", status: "cooldown", cooldownUntil: at(90) },
      { id: "b", status: "cooldown", cooldownUntil: at(42) },
      { id: "c", status: "cooldown", cooldownUntil: at(5), enabled: false },
    ]);
    expect(describeHeaderAccount(session(), accounts, NOW)).toMatchObject({
      kind: "waiting",
      accountId: "b",
    });
  });

  it("only considers the first enabled account when auto-fallback is off", () => {
    const accounts = pool(
      [{ id: "a", status: "cooldown", cooldownUntil: at(90) }, { id: "b" }],
      { autoFallbackEnabled: false },
    );
    expect(describeHeaderAccount(session(), accounts, NOW)).toMatchObject({
      kind: "waiting",
      accountId: "a",
    });
  });

  it("separates having no accounts from having none that can run", () => {
    expect(describeHeaderAccount(session(), pool([]), NOW)).toEqual({
      kind: "none",
      accountId: null,
      label: "No accounts",
    });
    const expired = pool([{ id: "a", status: "reauth_required" }]);
    expect(describeHeaderAccount(session(), expired, NOW)).toEqual({
      kind: "none",
      accountId: null,
      label: "No account ready",
    });
  });
});

describe("groupSwitchesByMessage", () => {
  const message = (id: string, minutes: number) =>
    ChatMessageSchema.parse({ id, role: "user", text: id, timestamp: at(minutes) });
  const messages = [message("u1", 0), message("a1", 0), message("u2", 10), message("a2", 10)];

  it("places each switch under the reply that was running", () => {
    const groups = groupSwitchesByMessage(messages, [
      switchAt("s1", 3),
      switchAt("s2", 4),
      switchAt("s3", 12),
    ]);
    expect([...groups].map(([id, list]) => [id, list.map((s) => s.id)])).toEqual([
      ["a1", ["s1", "s2"]],
      ["a2", ["s3"]],
    ]);
  });

  it("drops switches older than the first loaded message", () => {
    expect(groupSwitchesByMessage(messages, [switchAt("old", -5)]).size).toBe(0);
    expect(groupSwitchesByMessage([], [switchAt("s1", 3)]).size).toBe(0);
    expect(groupSwitchesByMessage(messages, undefined).size).toBe(0);
  });
});

describe("describeAccountSwitch", () => {
  it("says why the account changed and what happened to the conversation", () => {
    expect(describeAccountSwitch(switchAt("s", 0))).toBe("quota limit reached. Session resumed.");
    expect(
      describeAccountSwitch(
        switchAt("s", 0, { reason: "auth_expired", continuityMode: "context_handoff" }),
      ),
    ).toBe("sign-in expired. Chat history carried over.");
  });
});

describe("retryAccount", () => {
  const storeWith = (ok: boolean, error: string | null) => ({
    retryCooldown: vi.fn(async () => ok),
    getSnapshot: () => ({ error }) as never,
    dismissMessage: vi.fn(),
  });

  it("resets the cooldown of the given account", async () => {
    const store = storeWith(true, null);
    expect(await retryAccount(store, "claude", "b")).toBeNull();
    expect(store.retryCooldown).toHaveBeenCalledWith("claude", "b");
    expect(store.dismissMessage).not.toHaveBeenCalled();
  });

  it("returns the failure and clears it so Settings does not show it later", async () => {
    const store = storeWith(false, "Daemon unreachable");
    expect(await retryAccount(store, "claude", "b")).toBe("Daemon unreachable");
    expect(store.dismissMessage).toHaveBeenCalledOnce();
  });
});
