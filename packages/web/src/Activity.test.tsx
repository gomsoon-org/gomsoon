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

it("routes side chat activity to its visible parent chat and hides it when the parent is archived", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"),
    root = createRoot(host),
    open = vi.fn();
  const rows = [{ mode: "read" as const, action: "Screen", target: "Mac", recent: false }];
  vi.mocked(fetchActivity).mockResolvedValue({
    partial: false,
    groups: [
      { sessionId: "side-1", rows },
      { sessionId: "side-old", rows },
    ],
  });
  try {
    await act(async () =>
      root.render(
        <Activity
          connected
          chats={{
            "main-1": { title: "Main chat" },
            "side-1": { title: "Side question", sideChat: { parentSessionId: "main-1" } },
            "main-old": { title: "Old chat", archivedAt: "2027-01-01T00:00:00Z" },
            "side-old": { title: "Old side", sideChat: { parentSessionId: "main-old" } },
          }}
          onOpenChat={open}
          onClose={() => {}}
        />,
      ),
    );
    const buttons = host.querySelectorAll<HTMLButtonElement>(".activity-chat");
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toContain("Main chat");
    buttons[0].click();
    expect(open).toHaveBeenCalledWith("main-1");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
