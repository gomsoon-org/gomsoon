// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Activity } from "./Activity";
import { fetchActivity } from "./api";
vi.mock("./api", () => ({ fetchActivity: vi.fn() }));
it("opens only visible chats and clears stale activity across reconnect", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"),
    root = createRoot(host),
    open = vi.fn();
  const rows = [{ mode: "read" as const, action: "Screen", target: "Mac", recent: false }];
  vi.mocked(fetchActivity)
    .mockResolvedValueOnce({
      partial: false,
      groups: ["a", "b", "hidden", null].map((sessionId) => ({ sessionId, rows })),
    })
    .mockResolvedValue({ partial: false, groups: [] });
  const show = (connected: boolean) =>
    act(async () =>
      root.render(
        <Activity
          connected={connected}
          chats={{ a: { title: "First" }, b: { title: "Second" } }}
          onOpenChat={open}
          onClose={() => {}}
        />,
      ),
    );
  try {
    await show(true);
    expect(host.textContent).toContain("Unknown chat");
    const buttons = host.querySelectorAll<HTMLButtonElement>(".activity-chat");
    expect(buttons).toHaveLength(2);
    buttons[1].click();
    expect(open).toHaveBeenCalledWith("b");
    await show(false);
    expect(host.textContent).not.toContain("Second");
    await show(true);
    expect(host.textContent).toContain("No activity detected");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
