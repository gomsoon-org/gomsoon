import { afterEach, expect, it, vi } from "vitest";
import { activeView, closeFile, fileKey, openFile, readLayout } from "./ChatPanels";

afterEach(() => { vi.unstubAllGlobals(); });

it("starts new chats with no tools and restores only the requested chat", () => {
  const saved = { diff: true, terminal: true, width: 46, split: 35, selected: "term-a", files: [], view: null };
  vi.stubGlobal("localStorage", { getItem: (key: string) => key === "a" ? JSON.stringify(saved) : null });
  expect(readLayout("a")).toEqual(saved);
  expect(readLayout("b")).toMatchObject({ diff: false, terminal: false, selected: null });
});

it("can still open a chat if saved layout data is unreadable", () => {
  vi.stubGlobal("localStorage", { getItem: () => "invalid" });
  expect(readLayout("bad")).toMatchObject({ diff: false, terminal: false });
});

it("keeps the open files of a chat and drops what it cannot read", () => {
  const file = { messageId: "m", path: "/tmp/report.html" };
  const saved = { files: [file, { path: 7 }, null], view: fileKey(file) };
  vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(saved) });
  expect(readLayout("a")).toMatchObject({ files: [file], view: fileKey(file) });
});

const [a, b] = ["/tmp/a.html", "/tmp/b.html"].map((path) => ({ messageId: "m", path })) as [{ messageId: string; path: string }, { messageId: string; path: string }];
const layout = (patch: object) => ({ ...readLayout("none"), ...patch });
const tools = ["diff", "terminal"];

it("opens a file once and shows it again when its link is used again", () => {
  const first = layout(openFile(layout({}), a));
  const both = layout(openFile(first, b));
  expect(both.files).toEqual([a, b]);
  expect(activeView(both, tools)).toBe(fileKey(b));
  expect(openFile(both, a)).toEqual({ files: [a, b], view: fileKey(a) });
  const newer = { ...a, version: "2" };
  expect(openFile(both, newer)).toEqual({ files: [newer, b], view: fileKey(a) });
});

it("shows a neighbour after closing a file, and the tools as before after the last one", () => {
  const both = layout({ diff: true, files: [a, b], view: fileKey(b) });
  const one = layout({ ...both, ...closeFile(both, fileKey(b)) });
  expect(activeView(one, tools)).toBe(fileKey(a));
  expect(closeFile(one, fileKey(a))).toEqual({ files: [], view: null, diff: true, terminal: false });
  expect(closeFile(layout({ files: [a], view: "terminal" }), fileKey(a))).toMatchObject({ files: [], diff: false, terminal: true });
});

it("falls back to a file when the chat has no such tool, and to no tabs without files", () => {
  expect(activeView(layout({ files: [a], view: "terminal" }), ["diff"])).toBe(fileKey(a));
  expect(activeView(layout({ view: "diff" }), tools)).toBeNull();
});
