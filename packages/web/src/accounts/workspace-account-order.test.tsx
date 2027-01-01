import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  AccountsStateSchema,
  ChatSessionStateSchema,
  type AccountsState,
} from "@gomsoon/protocol";
import { findButton } from "../test-support/find-button";
import {
  clearWorkspaceAccountOrder,
  removeAccount,
  setWorkspaceAccountOrder,
} from "./accounts-state";
import { createAccountsStore, type AccountsApi } from "./accounts-store";
import { ChatAccountStatusView } from "./ChatAccountStatus";
import { WorkspaceAccountOrderModalView } from "./WorkspaceAccountOrderModal";

const NOW = Date.parse("2026-12-25T10:00:00.000Z");
const STAMP = "2026-12-20T00:00:00.000Z";

const acc = (id: string, label: string, extra: object = {}) => ({
  id,
  label,
  provider: "claude",
  kind: "isolated",
  createdAt: STAMP,
  updatedAt: STAMP,
  ...extra,
});

function makeState(workspaceOrders: Record<string, string[]> = {}): AccountsState {
  return AccountsStateSchema.parse({
    version: 1,
    providers: {
      claude: {
        provider: "claude",
        accounts: [acc("a1", "Personal"), acc("a2", "Work"), acc("a3", "Backup")],
        workspaceOrders,
      },
    },
  });
}

describe("accounts-state workspace order helpers", () => {
  it("sets and clears a single workspace order without changing default or other workspaces", () => {
    const s0 = makeState({ "ws-other": ["a3", "a2", "a1"] });
    const s1 = setWorkspaceAccountOrder(s0, "claude", "ws-work", ["a2", "a1", "a3"]);
    expect(s1.providers.claude.accounts.map((a) => a.id)).toEqual(["a1", "a2", "a3"]);
    expect(s1.providers.claude.workspaceOrders["ws-work"]).toEqual(["a2", "a1", "a3"]);
    expect(s1.providers.claude.workspaceOrders["ws-other"]).toEqual(["a3", "a2", "a1"]);

    const s2 = removeAccount(s1, "claude", "a2");
    expect(s2.providers.claude.workspaceOrders["ws-work"]).toEqual(["a1", "a3"]);
    expect(s2.providers.claude.workspaceOrders["ws-other"]).toEqual(["a3", "a1"]);

    const s3 = clearWorkspaceAccountOrder(s2, "claude", "ws-work");
    expect(s3.providers.claude.workspaceOrders["ws-work"]).toBeUndefined();
    expect(s3.providers.claude.workspaceOrders["ws-other"]).toEqual(["a3", "a1"]);
  });
});

describe("accounts-store workspace order mutations", () => {
  function setup(overrides: Partial<AccountsApi> = {}) {
    const initial = makeState();
    const api: AccountsApi = {
      fetchAccounts: vi.fn(async () => ({ accounts: initial, onboardingSessions: [] })),
      discoverDefaultAccounts: vi.fn(async () => initial),
      updatePolicy: vi.fn(async () => initial),
      reorderAccounts: vi.fn(async () => initial),
      setWorkspaceAccountOrder: vi.fn(async (provider, workspaceKey, accountIds) => ({
        ...setWorkspaceAccountOrder(initial, provider, workspaceKey, accountIds),
        version: 2,
      })),
      clearWorkspaceAccountOrder: vi.fn(async (provider, workspaceKey) => ({
        ...clearWorkspaceAccountOrder(initial, provider, workspaceKey),
        version: 3,
      })),
      updateAccount: vi.fn(async () => initial.providers.claude.accounts[0]!),
      resetCooldown: vi.fn(async () => initial.providers.claude.accounts[0]!),
      removeAccount: vi.fn(async () => ({
        removed: true,
        kind: "isolated" as const,
        logoutAttempted: false,
      })),
      startOnboarding: vi.fn(),
      startReauth: vi.fn(),
      submitOnboardingInput: vi.fn(),
      cancelOnboarding: vi.fn(),
      ...overrides,
    };
    const store = createAccountsStore(api);
    store.receiveHello({ accounts: initial, onboardingSessions: [] });
    return { store, api };
  }

  it("sets and clears workspace order and rolls back on failure", async () => {
    const { store, api } = setup();
    const ok = await store.setWorkspaceOrder("claude", "ws-work", ["a2", "a1", "a3"]);
    expect(ok).toBe(true);
    expect(api.setWorkspaceAccountOrder).toHaveBeenCalledWith("claude", "ws-work", [
      "a2",
      "a1",
      "a3",
    ]);
    expect(store.getSnapshot().accounts.providers.claude.workspaceOrders["ws-work"]).toEqual([
      "a2",
      "a1",
      "a3",
    ]);

    const cleared = await store.clearWorkspaceOrder("claude", "ws-work");
    expect(cleared).toBe(true);
    expect(api.clearWorkspaceAccountOrder).toHaveBeenCalledWith("claude", "ws-work");
    expect(
      store.getSnapshot().accounts.providers.claude.workspaceOrders["ws-work"],
    ).toBeUndefined();

    const failSetup = setup({
      setWorkspaceAccountOrder: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    const failed = await failSetup.store.setWorkspaceOrder("claude", "ws-work", ["a2", "a1", "a3"]);
    expect(failed).toBe(false);
    expect(failSetup.store.getSnapshot().error).toBe("boom");
    expect(
      failSetup.store.getSnapshot().accounts.providers.claude.workspaceOrders["ws-work"],
    ).toBeUndefined();
  });
});

describe("ChatAccountStatusView with per-workspace account order", () => {
  it("shows workspace order, names 'Using this workspace's order', and links to that workspace order", () => {
    const wsKey = "repo:/Users/dev/work/company-api/.git";
    const state = makeState({ [wsKey]: ["a2", "a3", "a1"] });
    const onOpenSettings = vi.fn();
    const viewProps = {
      session: ChatSessionStateSchema.parse({
        sessionId: "s1",
        workspaceId: "w1",
        provider: "claude",
        title: "Chat",
        cwd: "/Users/dev/work/company-api",
        updatedAt: STAMP,
      }),
      provider: "claude" as const,
      pool: state.providers.claude,
      workspaceKey: wsKey,
      nowMs: NOW,
      menuId: "menu-ws",
      onOpenSettings,
    };

    const html = renderToStaticMarkup(<ChatAccountStatusView {...viewProps} />);
    const [pill = "", menu = ""] = html.split('popover="auto"');
    expect(pill).toContain("Work");
    expect(menu).toContain("Using this workspace&#x27;s order");
    const rows = [...menu.matchAll(/<li[^>]*>(.*?)<\/li>/g)].map((m) =>
      m[1]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
    );
    expect(rows).toEqual(["1 Work Active", "2 Backup Ready", "3 Personal Ready"]);

    findButton(ChatAccountStatusView(viewProps), "Change order in Settings").props.onClick();
    expect(onOpenSettings).toHaveBeenCalledWith("claude", wsKey);
  });
});

describe("WorkspaceAccountOrderModalView", () => {
  it("renders custom order state with Use default order button, and default state with Open default settings", () => {
    const wsKey = "repo:/Users/dev/work/company-api/.git";
    const onReset = vi.fn(async () => true);
    const onOpenDefault = vi.fn();

    const customHtml = renderToStaticMarkup(
      <WorkspaceAccountOrderModalView
        workspaceKey={wsKey}
        workspaceName="company-api"
        accountsState={makeState({ [wsKey]: ["a2", "a1", "a3"] })}
        activeProvider="claude"
        nowMs={NOW}
        error={null}
        onSelectProvider={vi.fn()}
        onReorder={vi.fn(async () => true)}
        onReset={onReset}
        onOpenDefaultSettings={onOpenDefault}
        onClose={vi.fn()}
      />,
    );
    expect(customHtml).toMatch(/Claude Code.*Codex \/ GPT.*Antigravity.*Gemini CLI/);
    expect(customHtml).toContain("company-api");
    expect(customHtml).toContain("Using this workspace&#x27;s order");
    expect(customHtml).toContain("Use default order");

    const defaultHtml = renderToStaticMarkup(
      <WorkspaceAccountOrderModalView
        workspaceKey="ws-plain"
        workspaceName="personal-notes"
        accountsState={makeState()}
        activeProvider="claude"
        nowMs={NOW}
        error={null}
        onSelectProvider={vi.fn()}
        onReorder={vi.fn(async () => true)}
        onReset={onReset}
        onOpenDefaultSettings={onOpenDefault}
        onClose={vi.fn()}
      />,
    );
    expect(defaultHtml).toContain("Using the default order");
    expect(defaultHtml).not.toContain("Use default order");
    expect(defaultHtml).toContain("Open default settings");
  });

  it("shows clear override messaging when workspace custom order overrides earliest weekly reset, and weekly ordering when not custom", () => {
    const wsKey = "repo:/Users/dev/work/company-api/.git";
    const state = makeState({ [wsKey]: ["a1", "a2", "a3"] });
    state.providers.claude.policy.prioritizeEarliestWeeklyReset = true;
    const hour = 3_600_000;
    const day = 24 * hour;
    const usageAccounts = [
      {
        provider: "claude" as const,
        accountId: "a1",
        label: "Personal",
        status: "ready" as const,
        windows: [
          {
            id: "seven_day",
            label: "Weekly",
            periodMinutes: 10080,
            remaining: 60,
            resetsAt: NOW + 4 * day,
            observedAt: NOW,
            history: [],
            runsOutAt: null,
          },
        ],
      },
      {
        provider: "claude" as const,
        accountId: "a2",
        label: "Work",
        status: "ready" as const,
        windows: [
          {
            id: "seven_day",
            label: "Weekly",
            periodMinutes: 10080,
            remaining: 100,
            resetsAt: NOW + day + 2 * hour,
            observedAt: NOW,
            history: [],
            runsOutAt: null,
          },
        ],
      },
    ];

    const overrideHtml = renderToStaticMarkup(
      <WorkspaceAccountOrderModalView
        workspaceKey={wsKey}
        workspaceName="company-api"
        accountsState={state}
        usageAccounts={usageAccounts}
        activeProvider="claude"
        nowMs={NOW}
        error={null}
        onSelectProvider={vi.fn()}
        onReorder={vi.fn(async () => true)}
        onReset={vi.fn(async () => true)}
        onOpenDefaultSettings={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(overrideHtml).toContain("Overrides earliest weekly reset");
    expect(overrideHtml).toContain("Weekly resets in 1d 2h");

    const weeklyHtml = renderToStaticMarkup(
      <WorkspaceAccountOrderModalView
        workspaceKey="ws-plain"
        workspaceName="personal-notes"
        accountsState={state}
        usageAccounts={usageAccounts}
        activeProvider="claude"
        nowMs={NOW}
        error={null}
        onSelectProvider={vi.fn()}
        onReorder={vi.fn(async () => true)}
        onReset={vi.fn(async () => true)}
        onOpenDefaultSettings={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(weeklyHtml).toContain("Ordering by earliest weekly reset");
    expect(weeklyHtml).not.toContain("Overrides earliest weekly reset");

    const idleSession = ChatSessionStateSchema.parse({
      sessionId: "s-weekly",
      workspaceId: "w1",
      provider: "claude",
      title: "Chat",
      cwd: "/Users/dev/work/company-api",
      updatedAt: STAMP,
    });

    const chatHtml = renderToStaticMarkup(
      <ChatAccountStatusView
        session={idleSession}
        provider="claude"
        pool={state.providers.claude}
        usageAccounts={usageAccounts}
        workspaceKey="ws-plain"
        nowMs={NOW}
        menuId="menu-weekly"
        onOpenSettings={vi.fn()}
      />,
    );
    const [pill = "", menu = ""] = chatHtml.split('popover="auto"');
    expect(pill).toContain("Work");
    expect(menu).toContain("Ordering by earliest weekly reset");
    expect(menu).toContain("1d 2h");

    const chatOverrideHtml = renderToStaticMarkup(
      <ChatAccountStatusView
        session={idleSession}
        provider="claude"
        pool={state.providers.claude}
        usageAccounts={usageAccounts}
        workspaceKey={wsKey}
        nowMs={NOW}
        menuId="menu-override"
        onOpenSettings={vi.fn()}
      />,
    );
    const [oPill = "", oMenu = ""] = chatOverrideHtml.split('popover="auto"');
    expect(oPill).toContain("Personal");
    expect(oMenu).toContain("Overrides weekly reset");
  });
});
