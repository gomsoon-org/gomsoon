import type { UsageAccount, UsageWindow } from "@gomsoon/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi, afterEach } from "vitest";
import {
  accountKey,
  amount,
  defaultPins,
  duration,
  itemKey,
  menuReading,
  ordered,
  preferences,
  segments,
} from "./model";
import { History } from "./History";
import { AccountStatusNote } from "./Usage";

function reading(id: string, remaining: number, periodMinutes = 10080): UsageWindow {
  return {
    id,
    label: id,
    remaining,
    periodMinutes,
    observedAt: 10,
    resetsAt: 100,
    runsOutAt: null,
    history: [
      { at: 1, resetsAt: 100, remaining: 90 },
      { at: 10, resetsAt: 100, remaining },
    ],
  };
}
function account(id: string): UsageAccount {
  return {
    provider: "antigravity",
    accountId: id,
    label: id,
    status: "ready",
    windows: [reading("3p-week", 40), reading("gemini-short", 5, 300)],
  };
}
afterEach(() => vi.unstubAllGlobals());
describe("Usage", () => {
  it("keeps the server order separate from card order, pinning the tightest three readings by default", () => {
    const accounts = ["a", "b", "c", "d"].map(account);
    expect(ordered(accounts, [accountKey(accounts[2])]).map((a) => a.label)).toEqual(["c", "a", "b", "d"]);
    expect(defaultPins(accounts)).toEqual(accounts.slice(0, 3).map((a) => itemKey(a, a.windows[1])));
    expect(menuReading(accounts, "antigravity")?.a.label).toBe("a");
  });
  it("matches the chat account and model group without substituting a different account", () => {
    const accounts = ["a", "b"].map(account);
    expect(menuReading(accounts, "antigravity", "b", "claude-opus")).toMatchObject({
      a: { label: "b" },
      w: { remaining: 40 },
    });
    expect(menuReading(accounts, "antigravity", "a", "gemini-pro")?.w?.remaining).toBe(5);
    expect(menuReading(accounts, "antigravity", "unknown")).toBeUndefined();
  });
  it("keeps explicitly empty pins and resets invalid settings", () => {
    const value = { used: true, limit: 4, pins: [], order: [] };
    vi.stubGlobal("localStorage", { getItem: (key: string) => (key === "ok" ? JSON.stringify(value) : "{") });
    expect(preferences("ok")).toEqual(value);
    expect(preferences("bad")).toEqual({ used: false, limit: 3, pins: null, order: [] });
    expect(amount(13, true)).toBe(87);
    expect(duration(61 * 60000)).toBe("1h 1m");
  });
  it("splits changed resets, unexplained jumps and gaps over one day", () => {
    const w = reading("weekly", 3);
    w.observedAt = 86400009;
    w.history = [
      { at: 1, remaining: 95, resetsAt: 50 },
      { at: 2, remaining: 80, resetsAt: 100 },
      { at: 3, remaining: 90, resetsAt: 100 },
      { at: 4, remaining: 65, resetsAt: 100 },
    ];
    expect(segments(w).map((part) => part.map((p) => p.at))).toEqual([[1], [2], [3, 4], [86400009]]);
  });
  it("draws one weekly line per account with the used values, excluding five-hour points", () => {
    const html = renderToStaticMarkup(<History accounts={["a", "b"].map(account)} used />);
    expect(html.match(/<polyline/g)).toHaveLength(2);
    expect(html).toContain("60%");
    expect(html).not.toContain("95%");
    expect(renderToStaticMarkup(<History accounts={[]} used={false} />)).toContain("No usage history");
  });
  it("renders verification status and refresh hint for reauth_required accounts", () => {
    const agyHtml = renderToStaticMarkup(
      <AccountStatusNote
        account={{
          ...account("bear"),
          status: "reauth_required",
          error: "Verify your account to continue.",
          windows: [],
        }}
      />,
    );
    expect(agyHtml).toContain("Re-login or verification needed");
    expect(agyHtml).toContain("Verify your account to continue. Press Refresh after verifying.");

    const claudeHtml = renderToStaticMarkup(
      <AccountStatusNote
        account={{
          ...account("work"),
          provider: "claude",
          status: "reauth_required",
          error: "Session expired.",
          windows: [],
        }}
      />,
    );
    expect(claudeHtml).toContain("Re-login needed");
    expect(claudeHtml).toContain("Session expired.");
    expect(claudeHtml).not.toContain("Press Refresh after verifying.");
  });
});
