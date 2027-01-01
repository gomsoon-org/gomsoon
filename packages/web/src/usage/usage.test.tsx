// @vitest-environment jsdom
import type { UsageAccount, UsageWindow } from "@gomsoon/protocol";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi, afterEach } from "vitest";
import {
  accountKey,
  amount,
  defaultPins,
  duration,
  fitCount,
  itemKey,
  menuReading,
  ordered,
  preferences,
  segments,
} from "./model";
import { History } from "./History";
import { AccountStatusNote, UsageProvider, UsageStrip } from "./Usage";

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
  it("keeps explicitly empty pins, accepts legacy limit settings, and resets invalid settings", () => {
    const value = { used: true, pins: [], order: [] };
    const legacy = { used: true, limit: 3, pins: ["a"], order: ["b"] };
    vi.stubGlobal("localStorage", {
      getItem: (key: string) =>
        key === "ok" ? JSON.stringify(value) : key === "legacy" ? JSON.stringify(legacy) : "{",
    });
    expect(preferences("ok")).toEqual(value);
    expect(preferences("legacy")).toEqual({ used: true, pins: ["a"], order: ["b"] });
    expect(preferences("bad")).toEqual({ used: false, pins: null, order: [] });
    expect(amount(13, true)).toBe(87);
    expect(duration(61 * 60000)).toBe("1h 1m");
  });
  it("fits as many pinned items as the available width allows before showing an overflow count", () => {
    expect(fitCount(400, [], 9, () => 18)).toBe(0);
    // 5 items of 70px + 4 gaps of 9px = 386px -> all 5 fit without an overflow badge
    expect(fitCount(386, [70, 70, 70, 70, 70], 9, () => 18)).toBe(5);
    // 1px narrower: 4 items + 4 gaps + 18px "+1" = 280 + 36 + 18 = 334px <= 385 -> 4 fit
    expect(fitCount(385, [70, 70, 70, 70, 70], 9, () => 18)).toBe(4);
    // 300px: 3 items + 3 gaps + 18px "+2" = 210 + 27 + 18 = 255px <= 300 -> 3 fit
    expect(fitCount(300, [70, 70, 70, 70, 70], 9, () => 18)).toBe(3);
    // Very narrow width still keeps at least one item
    expect(fitCount(40, [70, 70, 70], 9, () => 18)).toBe(1);
    // Unmeasured layout keeps all items rather than truncating arbitrarily
    expect(fitCount(0, [70, 70, 70, 70, 70], 9, () => 18)).toBe(5);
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
  it("shows all pinned items that fit in the measured sidebar width and collapses only on overflow", async () => {
    const accounts: UsageAccount[] = [
      {
        provider: "claude",
        accountId: "c1",
        label: "Claude",
        status: "ready",
        windows: [reading("w1", 96), reading("w2", 80, 300)],
      },
      {
        provider: "codex",
        accountId: "x1",
        label: "Codex",
        status: "ready",
        windows: [reading("w1", 95), reading("w2", 75, 300)],
      },
      {
        provider: "antigravity",
        accountId: "a1",
        label: "Antigravity",
        status: "ready",
        windows: [reading("w1", 41)],
      },
    ];
    const allPins = accounts.flatMap((a) => a.windows.map((w) => itemKey(a, w)));
    const store = new Map<string, string>([
      ["gomsoon.usage.v1.local", JSON.stringify({ used: false, limit: 3, order: [], pins: allPins })],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({ accounts, observedAt: 10 }),
      }),
    );

    let stripWidth = 420;
    let resizeCb: ResizeObserverCallback | null = null;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          resizeCb = cb;
        }
        observe() {}
        disconnect() {}
      },
    );

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      let width = 0;
      if (this.classList.contains("usage-strip")) width = stripWidth;
      else if (this.dataset.usageMeasureItem !== undefined) width = 70;
      else if (this.dataset.usageMeasureOverflow !== undefined) width = 18;
      return { width, height: 20, top: 0, left: 0, bottom: 20, right: width, x: 0, y: 0, toJSON: () => ({}) };
    });
    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation(
      () =>
        ({
          paddingLeft: "9px",
          paddingRight: "9px",
          columnGap: "9px",
          gap: "9px",
        }) as CSSStyleDeclaration,
    );

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <UsageProvider host="local" connected>
            <UsageStrip />
          </UsageProvider>,
        );
      });

      const visibleSpans = () => host.querySelectorAll(".usage-strip > span:not([aria-hidden])");
      const overflowBadge = () => host.querySelector(".usage-strip > small:not([aria-hidden])");

      // 420 - 18 = 402px inner width; 5 items * 70 + 4 * 9 = 386px <= 402px -> all 5 shown, no +N
      expect(visibleSpans()).toHaveLength(5);
      expect(overflowBadge()).toBeNull();

      // Narrow to 280px (262px inner): 3 items * 70 + 3 * 9 + 18 = 255px <= 262px -> 3 items + "+2"
      stripWidth = 280;
      await act(async () => {
        resizeCb?.([] as ResizeObserverEntry[], {} as ResizeObserver);
      });
      expect(visibleSpans()).toHaveLength(3);
      expect(overflowBadge()?.textContent).toBe("+2");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      rectSpy.mockRestore();
      styleSpy.mockRestore();
    }
  });
});
