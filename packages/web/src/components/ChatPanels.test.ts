import { afterEach, expect, it, vi } from "vitest";
import {
  activeView,
  canFitSplitWorkbench,
  clampSplitRatio,
  closeFile,
  closeSplitPane,
  fileKey,
  openFile,
  openInSecondarySplit,
  openWebTab,
  readLayout,
  setPrimaryView,
  setSecondaryView,
  splitViews,
  toggleSplit,
  updateWebTab,
} from "./ChatPanels";

afterEach(() => { vi.unstubAllGlobals(); });

it("starts new chats with no tools and restores only the requested chat", () => {
  const saved = {
    diff: true, pr: false, terminal: true, side: false, subagents: false, plan: false,
    width: 46, split: 35, selected: "term-a", files: [], view: null,
    splitView: null, splitRatio: 50,
  };
  vi.stubGlobal("localStorage", { getItem: (key: string) => key === "a" ? JSON.stringify(saved) : null });
  expect(readLayout("a")).toEqual(saved);
  expect(readLayout("b")).toMatchObject({ diff: false, terminal: false, selected: null, splitView: null, splitRatio: 50 });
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
  expect(closeFile(one, fileKey(a))).toEqual({ files: [], view: null, diff: true, pr: false, terminal: false, side: false, subagents: false, plan: false });
  expect(closeFile(layout({ files: [a], view: "terminal" }), fileKey(a))).toMatchObject({ files: [], diff: false, terminal: true });
});

it("falls back to a file when the chat has no such tool, and to no tabs without files", () => {
  expect(activeView(layout({ files: [a], view: "terminal" }), ["diff"])).toBe(fileKey(a));
  expect(activeView(layout({ view: "diff" }), tools)).toBeNull();
});

const web = { id: "w1", url: "https://example.com/a" };

it("opens a web page beside the files, once for each address", () => {
  const one = layout(openWebTab(layout({ files: [a] }), web));
  expect(one.files).toEqual([a, web]);
  expect(activeView(one, tools)).toBe(fileKey(web));
  expect(openWebTab(layout({ ...one, view: fileKey(a) }), { id: "w2", url: web.url })).toEqual({ files: [a, web], view: fileKey(web) });
  const two = layout(openWebTab(one, { id: "w2", url: "https://example.com/b" }));
  expect(two.files).toHaveLength(3);
  expect(closeFile(two, fileKey({ id: "w2", url: "x" }))).toEqual({ files: [a, web], view: fileKey(web) });
});

it("follows a web tab to its next page without changing which tab it is", () => {
  const moved = updateWebTab(layout({ files: [a, web], view: fileKey(web) }), fileKey(web), { url: "https://example.com/c", title: "C" });
  expect(moved).toEqual({ files: [a, { id: "w1", url: "https://example.com/c", title: "C" }] });
  expect(updateWebTab(layout({ files: [a] }), fileKey(web), { title: "late" })).toEqual({ files: [a] });
});

it("restores web tabs only in the app that can show them, and only at a web address", () => {
  const saved = { files: [{ ...web, title: "A" }, { id: "x", url: "file:///etc/hosts" }, { id: "y", url: "javascript:alert(1)" }, { id: 7, url: web.url }] };
  vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(saved) });
  expect(readLayout("a").files).toEqual([]);
  vi.stubGlobal("gomsoonDesktop", { webTabs: {} });
  expect(readLayout("a").files).toEqual([{ ...web, title: "A" }]);
});

it("persists and clamps splitView and splitRatio in saved layout", () => {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => {
      if (key === "clamped-low") return JSON.stringify({ splitView: "diff", splitRatio: 5 });
      if (key === "clamped-high") return JSON.stringify({ splitView: "terminal", splitRatio: 95 });
      if (key === "invalid") return JSON.stringify({ splitView: 123, splitRatio: "bad" });
      return null;
    },
  });
  expect(readLayout("clamped-low")).toMatchObject({ splitView: "diff", splitRatio: 20 });
  expect(readLayout("clamped-high")).toMatchObject({ splitView: "terminal", splitRatio: 80 });
  expect(readLayout("invalid")).toMatchObject({ splitView: null, splitRatio: 50 });
  expect(clampSplitRatio(12)).toBe(20);
  expect(clampSplitRatio(88)).toBe(80);
  expect(clampSplitRatio(47.6)).toBe(48);
});

it("toggles side-by-side split for file+tool, tool+tool, and file+file combinations", () => {
  // File Preview + Diff
  const withFile = layout({ files: [a], view: fileKey(a) });
  const splitFileDiff = layout({ ...withFile, ...toggleSplit(withFile, tools) });
  expect(splitViews(splitFileDiff, tools, true)).toEqual({ primary: fileKey(a), secondary: "diff" });

  // Switch secondary to Terminal
  const splitFileTerm = layout({ ...splitFileDiff, ...setSecondaryView(splitFileDiff, tools, "terminal") });
  expect(splitViews(splitFileTerm, tools, true)).toEqual({ primary: fileKey(a), secondary: "terminal" });

  // Tool-only split (Diff + Terminal without files)
  const diffOnly = layout({ diff: true });
  const splitDiffTerm = layout({ ...diffOnly, ...toggleSplit(diffOnly, tools) });
  expect(splitViews(splitDiffTerm, tools, true)).toEqual({ primary: "diff", secondary: "terminal" });

  // Two File Previews side by side
  const twoFiles = layout({ files: [a, b], view: fileKey(a), splitView: fileKey(b) });
  expect(splitViews(twoFiles, tools, true)).toEqual({ primary: fileKey(a), secondary: fileKey(b) });
});

it("swaps panes when selecting the opposite pane's active view", () => {
  const split = layout({ files: [a], view: fileKey(a), splitView: "diff" });
  const swappedFromPrimary = layout({ ...split, ...setPrimaryView(split, tools, "diff") });
  expect(splitViews(swappedFromPrimary, tools, true)).toEqual({ primary: "diff", secondary: fileKey(a) });

  const swappedFromSecondary = layout({ ...swappedFromPrimary, ...setSecondaryView(swappedFromPrimary, tools, "diff") });
  expect(splitViews(swappedFromSecondary, tools, true)).toEqual({ primary: fileKey(a), secondary: "diff" });
});

it("collapses cleanly when closing a split pane or closing the split file tab", () => {
  const split = layout({ files: [a], view: fileKey(a), splitView: "diff" });
  const closedSecondary = layout({ ...split, ...closeSplitPane(split, "secondary", tools) });
  expect(closedSecondary.splitView).toBeNull();
  expect(splitViews(closedSecondary, tools, true)).toEqual({ primary: fileKey(a), secondary: null });

  const closedPrimary = layout({ ...split, ...closeSplitPane(split, "primary", tools) });
  expect(closedPrimary.splitView).toBeNull();
  expect(splitViews(closedPrimary, tools, true)).toEqual({ primary: "diff", secondary: null });

  // Closing the file shown in secondary collapses split cleanly
  const fileInSecondary = layout({ files: [a, b], view: fileKey(a), splitView: fileKey(b) });
  const afterCloseB = layout({ ...fileInSecondary, ...closeFile(fileInSecondary, fileKey(b)) });
  expect(afterCloseB.splitView).toBeNull();
  expect(afterCloseB.view).toBe(fileKey(a));
});

it("falls back to single-pane when allowSplit is false without losing saved splitView", () => {
  const split = layout({ files: [a], view: fileKey(a), splitView: "terminal", splitRatio: 62 });
  expect(splitViews(split, tools, false)).toEqual({ primary: fileKey(a), secondary: null });
  expect(split.splitView).toBe("terminal");
  expect(split.splitRatio).toBe(62);
  expect(splitViews(split, tools, true)).toEqual({ primary: fileKey(a), secondary: "terminal" });
});

it("computes split fit from container width and keeps drop-to-split idempotent", () => {
  expect(canFitSplitWorkbench(1200, 42)).toBe(true);
  expect(canFitSplitWorkbench(890, 42)).toBe(true);
  expect(canFitSplitWorkbench(880, 42)).toBe(false);
  expect(canFitSplitWorkbench(null, 42)).toBe(true);

  const withFile = layout({ files: [a], view: fileKey(a) });
  const dropped = layout({ ...withFile, ...openInSecondarySplit(withFile, tools, "terminal") });
  expect(splitViews(dropped, tools, true)).toEqual({ primary: fileKey(a), secondary: "terminal" });
  expect(openInSecondarySplit(dropped, tools, "terminal")).toEqual({});

  // Closing the last file while two tools are split preserves the primary tool flag for narrow fallback
  const toolsSplitWithFile = layout({ files: [a], view: "diff", splitView: "terminal" });
  const afterClose = layout({ ...toolsSplitWithFile, ...closeFile(toolsSplitWithFile, fileKey(a)) });
  expect(afterClose).toMatchObject({ files: [], view: "diff", splitView: "terminal", diff: true });
});
