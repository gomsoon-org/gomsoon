import { afterEach, expect, it, vi } from "vitest";
import { readLayout } from "./ChatPanels";

afterEach(() => { vi.unstubAllGlobals(); });

it("starts new chats with no tools and restores only the requested chat", () => {
  const saved = { diff: true, terminal: true, width: 46, split: 35, selected: "term-a" };
  vi.stubGlobal("localStorage", { getItem: (key: string) => key === "a" ? JSON.stringify(saved) : null });
  expect(readLayout("a")).toEqual(saved);
  expect(readLayout("b")).toMatchObject({ diff: false, terminal: false, selected: null });
});

it("can still open a chat if saved layout data is unreadable", () => {
  vi.stubGlobal("localStorage", { getItem: () => "invalid" });
  expect(readLayout("bad")).toMatchObject({ diff: false, terminal: false });
});
