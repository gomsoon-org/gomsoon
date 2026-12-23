import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  AccountsStateSchema,
  ChatSessionStateSchema,
  type ChatSessionState,
} from "@gomsoon/protocol";
import { findButton } from "../test-support/find-button";
import { createAccountsStore, type AccountsApi } from "./accounts-store";
import { ChatAccountStatus, ChatAccountStatusView } from "./ChatAccountStatus";

const NOW = Date.parse("2026-12-23T10:00:00.000Z");
const STAMP = "2026-12-20T00:00:00.000Z";

const account = (id: string, label: string, extra: object = {}) => ({
  id,
  label,
  provider: "claude",
  kind: "isolated",
  createdAt: STAMP,
  updatedAt: STAMP,
  ...extra,
});

function props(
  accounts: object[],
  overrides: { session?: Partial<ChatSessionState>; autoFallbackEnabled?: boolean } = {},
) {
  return {
    session: ChatSessionStateSchema.parse({
      sessionId: "s1",
      workspaceId: "w1",
      provider: "claude",
      title: "Chat",
      cwd: "/repo",
      updatedAt: STAMP,
      ...overrides.session,
    }),
    provider: "claude" as const,
    pool: AccountsStateSchema.parse({
      providers: {
        claude: {
          provider: "claude",
          policy: { autoFallbackEnabled: overrides.autoFallbackEnabled ?? true },
          accounts,
        },
      },
    }).providers.claude,
    nowMs: NOW,
    menuId: "menu-1",
    onOpenSettings: vi.fn(),
  };
}

const FIVE = [
  account("a", "Personal Max", { status: "cooldown", cooldownUntil: "2026-12-23T12:14:00.000Z" }),
  account("b", "Work Team"),
  account("c", "Side Project"),
  account("d", "Old Laptop", { status: "reauth_required" }),
  account("e", "Backup", { enabled: false }),
];

describe("ChatAccountStatusView", () => {
  it("shows the active account in the header and lists every account in order with its status", () => {
    const html = renderToStaticMarkup(<ChatAccountStatusView {...props(FIVE)} />);
    const [pill = "", menu = ""] = html.split('popover="auto"');
    expect(pill).toMatch(/popovertarget="menu-1"/i);
    expect(pill).toContain("Claude Code");
    expect(pill).toContain("Work Team");
    expect(pill).toContain("Active");
    const rows = [...menu.matchAll(/<li[^>]*>(.*?)<\/li>/g)].map((m) =>
      m[1]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
    );
    expect(rows).toEqual([
      "1 Personal Max Ready in 2h 14m",
      "2 Work Team Active",
      "3 Side Project Ready",
      "4 Old Laptop Re-login needed",
      "5 Backup Disabled",
    ]);
  });

  it("names the order in use and changes it in Settings only", () => {
    const view = props(FIVE);
    const html = renderToStaticMarkup(<ChatAccountStatusView {...view} />);
    expect(html).toContain("Using the default order");
    expect(html.match(/<li[^>]*>.*?<\/li>/g)!.join("")).not.toMatch(/<button|<a /);
    findButton(ChatAccountStatusView(view), "Change order in Settings").props.onClick();
    expect(view.onOpenSettings).toHaveBeenCalledWith("claude");
  });

  it("says when auto-fallback is off, because then only the first account runs", () => {
    const html = renderToStaticMarkup(
      <ChatAccountStatusView {...props(FIVE, { autoFallbackEnabled: false })} />,
    );
    expect(html).toContain("Auto-fallback is off");
  });

  it("shows the countdown while a turn waits, then says it is resuming", () => {
    const quotaWait = {
      waitToken: "w",
      turnId: "t",
      provider: "claude" as const,
      targetAccountId: "a",
      targetAccountLabel: "Personal Max",
      resumeAt: "2026-12-23T12:14:00.000Z",
      startedAt: STAMP,
    };
    const view = props(FIVE, { session: { status: "waiting_for_quota", quotaWait } });
    const pill = (nowMs: number) =>
      renderToStaticMarkup(<ChatAccountStatusView {...view} nowMs={nowMs} />)
        .split("</button>")[0]!
        .replace(/<[^>]+>/g, "");
    expect(pill(NOW)).toContain("Personal Max Ready in 2h 14m");
    expect(pill(Date.parse(quotaWait.resumeAt))).toContain("Personal Max Resuming…");
  });

  it("offers Settings when no account is connected", () => {
    const view = props([]);
    const html = renderToStaticMarkup(<ChatAccountStatusView {...view} />);
    expect(html).toContain("No Claude Code accounts connected.");
    findButton(ChatAccountStatusView(view), "Add one in Settings").props.onClick();
    expect(view.onOpenSettings).toHaveBeenCalledWith("claude");
  });
});

describe("ChatAccountStatus", () => {
  function render(isRemoteHost: boolean): string {
    const { session, pool, onOpenSettings } = props(FIVE);
    const store = createAccountsStore({} as AccountsApi);
    const accounts = AccountsStateSchema.parse({ providers: { claude: pool } });
    store.receiveHello({ accounts, onboardingSessions: [] });
    return renderToStaticMarkup(
      <ChatAccountStatus
        store={store}
        session={session}
        isRemoteHost={isRemoteHost}
        onOpenSettings={onOpenSettings}
      />,
    );
  }

  it("never shows this machine's accounts as those of a paired Mac", () => {
    expect(render(false)).toContain("Work Team");

    const html = render(true);
    expect(html).toContain("Claude Code");
    expect(html).not.toContain("Work Team");
    expect(html).not.toContain("<button");
  });
});
