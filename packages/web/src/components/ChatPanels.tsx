import { useCallback, useEffect, useRef, useState } from "react";
import { isWebAddress, webTabs } from "../lib/web-links";

/** A file from a reply, open in the side panel. Its link names the version it found last. */
export type OpenFile = { messageId: string; path: string; version?: string };
/** A web page there. It keeps its id while the page moves to other addresses. */
export type WebTab = { id: string; url: string; title?: string };
export type OpenTab = OpenFile | WebTab;
export const isWebTab = (tab: OpenTab): tab is WebTab => "url" in tab;
export const fileKey = (tab: OpenTab) => isWebTab(tab) ? "web:" + tab.id : JSON.stringify([tab.messageId, tab.path]);
const MAX_FILES = 8;
const MIN_SPLIT_RATIO = 20;
const MAX_SPLIT_RATIO = 80;
const DEFAULT_SPLIT_RATIO = 50;
const OUTER_COLLAPSE_PX = 120;
const SPLIT_COLLAPSE_PX = 96;
export const MIN_SPLIT_WORKBENCH_PX = 600;

export function clampSplitRatio(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SPLIT_RATIO;
  return Math.round(Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, value)));
}

/** Computes whether the container width can host a side-by-side split workbench (>= 600px). */
export function canFitSplitWorkbench(containerWidth: number | null, toolWidthPercent: number): boolean {
  if (containerWidth === null) return true;
  const minTrack = Math.min(MIN_SPLIT_WORKBENCH_PX, containerWidth * 0.68);
  const maxTrack = containerWidth * 0.78;
  const desired = containerWidth * (toolWidthPercent / 100);
  const effective = Math.min(maxTrack, Math.max(minTrack, desired));
  return effective >= MIN_SPLIT_WORKBENCH_PX;
}

const initial = {
  diff: false, pr: false, terminal: false, side: false, subagents: false, plan: false, width: 42, split: 50, selected: null as string | null,
  files: [] as OpenTab[],
  /** With files open one thing shows at a time: "diff", "pr", "terminal", "side", "subagents", "plan" or the key of a file or web page. */
  view: null as string | null,
  /** Secondary pane key when side-by-side split is active on desktop. */
  splitView: null as string | null,
  /** Left pane percentage (20..80) when side-by-side split is active. */
  splitRatio: DEFAULT_SPLIT_RATIO,
};
export type Layout = typeof initial;

export type ToolKey = "plan" | "subagents" | "side" | "pr" | "diff" | "terminal";
const TOOL_KEYS: readonly ToolKey[] = ["plan", "subagents", "side", "pr", "diff", "terminal"];

function isToolKey(key: string): key is ToolKey {
  return (TOOL_KEYS as readonly string[]).includes(key);
}

function availableKeys(files: readonly OpenTab[], tools: readonly string[]): string[] {
  return [...tools, ...files.map(fileKey)];
}

function openToolKey(layout: Layout, tools: readonly string[], exclude?: string | null): string | null {
  for (const key of TOOL_KEYS) {
    if (key !== exclude && tools.includes(key) && layout[key]) return key;
  }
  return null;
}

function currentPrimary(layout: Layout, tools: readonly string[], exclude?: string | null): string | null {
  const available = availableKeys(layout.files, tools);
  if (layout.view && layout.view !== exclude && available.includes(layout.view)) return layout.view;
  const openTool = openToolKey(layout, tools, exclude);
  if (openTool) return openTool;
  const lastFile = [...layout.files].reverse().map(fileKey).find((k) => k !== exclude);
  if (lastFile) return lastFile;
  return available.find((k) => k !== exclude) ?? null;
}

function defaultSecondary(primary: string, files: readonly OpenTab[], tools: readonly string[]): string | null {
  const available = availableKeys(files, tools).filter((k) => k !== primary);
  if (!available.length) return null;
  const preferred =
    primary === "diff"
      ? ["terminal", "pr", ...files.map(fileKey)]
      : primary === "terminal"
        ? ["diff", "pr", ...files.map(fileKey)]
        : ["diff", "terminal", "pr", ...files.map(fileKey)];
  for (const candidate of preferred) {
    if (available.includes(candidate)) return candidate;
  }
  return available[0] ?? null;
}

function toolFlagsForSingle(layout: Layout, key: string | null): Partial<Layout> {
  return {
    diff: key === "diff" || (key === null && layout.diff),
    pr: key === "pr" || (key === null && layout.pr),
    terminal: key === "terminal" || (key === null && layout.terminal),
    side: key === "side" || (key === null && layout.side),
    subagents: key === "subagents" || (key === null && layout.subagents),
    plan: key === "plan" || (key === null && layout.plan),
  };
}

function openKeyInPrimary(layout: Layout, files: OpenTab[], key: string): Partial<Layout> {
  if (layout.splitView === key) {
    return { files, view: key, splitView: layout.view && layout.view !== key ? layout.view : null };
  }
  return { files, view: key };
}

/** What the panel shows while files are open, else null. */
export function activeView({ files, view }: Pick<Layout, "files" | "view">, tools: readonly string[]) {
  if (!files.length) return null;
  const known = view !== null && (tools.includes(view) || files.some(file => fileKey(file) === view));
  return known ? view : fileKey(files.at(-1)!);
}

/** Resolves primary and secondary split views; gracefully falls back to single-pane when allowSplit is false. */
export function splitViews(
  layout: Layout,
  tools: readonly string[],
  allowSplit: boolean,
): { primary: string | null; secondary: string | null } {
  if (!allowSplit) {
    return { primary: activeView(layout, tools), secondary: null };
  }
  const available = availableKeys(layout.files, tools);
  if (layout.splitView && available.includes(layout.splitView)) {
    const primary = currentPrimary(layout, tools, layout.splitView);
    if (primary) return { primary, secondary: layout.splitView };
    return { primary: layout.splitView, secondary: null };
  }
  return { primary: activeView(layout, tools), secondary: null };
}

/** Toggles side-by-side split mode or moves a specific tab into the secondary split slot. */
export function toggleSplit(layout: Layout, tools: readonly string[], targetKey?: string): Partial<Layout> {
  const available = availableKeys(layout.files, tools);
  if (available.length < 2) return {};

  if (targetKey !== undefined) {
    if (!available.includes(targetKey)) return {};
    if (layout.splitView === targetKey) {
      return closeSplitPane(layout, "secondary", tools);
    }
    const primary = currentPrimary(layout, tools, targetKey);
    if (!primary) return {};
    return { view: primary, splitView: targetKey };
  }

  if (layout.splitView && available.includes(layout.splitView)) {
    return closeSplitPane(layout, "secondary", tools);
  }

  const primary = currentPrimary(layout, tools);
  if (!primary) return {};
  const secondary = defaultSecondary(primary, layout.files, tools);
  if (!secondary) return {};
  return { view: primary, splitView: secondary };
}

/** Moves a dragged tab into the secondary split slot without toggling it off if already there. */
export function openInSecondarySplit(layout: Layout, tools: readonly string[], targetKey: string): Partial<Layout> {
  const available = availableKeys(layout.files, tools);
  if (available.length < 2 || !available.includes(targetKey)) return {};
  if (layout.splitView === targetKey) return {};
  const primary = currentPrimary(layout, tools, targetKey);
  if (!primary) return {};
  return { view: primary, splitView: targetKey };
}

/** Sets the primary pane view, swapping with secondary if it already holds that view. */
export function setPrimaryView(layout: Layout, tools: readonly string[], key: string): Partial<Layout> {
  if (layout.splitView === key) {
    const prevPrimary = currentPrimary(layout, tools, key);
    return { view: key, splitView: prevPrimary };
  }
  return { view: key };
}

/** Sets the secondary pane view, swapping with primary if it already holds that view. */
export function setSecondaryView(layout: Layout, tools: readonly string[], key: string): Partial<Layout> {
  const prevPrimary = currentPrimary(layout, tools, layout.splitView);
  if (prevPrimary === key) {
    return { view: layout.splitView ?? currentPrimary(layout, tools, key), splitView: key };
  }
  return { view: prevPrimary, splitView: key };
}

/** Collapses split mode cleanly by closing either pane and preserving the remaining pane. */
export function closeSplitPane(
  layout: Layout,
  pane: "primary" | "secondary",
  tools: readonly string[],
): Partial<Layout> {
  const { primary, secondary } = splitViews(layout, tools, true);
  const keep = pane === "secondary" ? primary : secondary;
  if (layout.files.length > 0) {
    return { view: keep, splitView: null };
  }
  return {
    splitView: null,
    view: null,
    ...toolFlagsForSingle(layout, keep),
  };
}

export function openFile(layout: Layout, file: OpenFile): Partial<Layout> {
  const key = fileKey(file);
  const known = layout.files.some(other => fileKey(other) === key);
  const nextFiles = known
    ? layout.files.map(other => fileKey(other) === key ? file : other)
    : [...layout.files, file].slice(-MAX_FILES);
  return openKeyInPrimary(layout, nextFiles, key);
}

export function openWebTab(layout: Layout, tab: WebTab): Partial<Layout> {
  const known = layout.files.find(other => isWebTab(other) && other.url === tab.url);
  if (known) {
    return openKeyInPrimary(layout, layout.files, fileKey(known));
  }
  return { files: [...layout.files, tab].slice(-MAX_FILES), view: fileKey(tab) };
}

export function updateWebTab({ files }: Layout, key: string, change: Partial<WebTab>): Partial<Layout> {
  return { files: files.map(tab => isWebTab(tab) && fileKey(tab) === key ? { ...tab, ...change } : tab) };
}

export function closeFile(layout: Layout, key: string): Partial<Layout> {
  const { files, view, splitView, diff, pr, terminal, side, subagents, plan } = layout;
  const index = files.findIndex(file => fileKey(file) === key);
  const rest = files.filter(file => fileKey(file) !== key);
  // The last file takes the tabs with it. A tool that was on view or splitView stays.
  if (!rest.length) {
    const remainingSplit = splitView && splitView !== key && isToolKey(splitView) ? splitView : null;
    const remainingView = view && view !== key && isToolKey(view) ? view : null;
    if (remainingView && remainingSplit && remainingView !== remainingSplit) {
      return {
        files: rest,
        view: remainingView,
        splitView: remainingSplit,
        ...toolFlagsForSingle(layout, remainingView),
      };
    }
    const kept = remainingView ?? remainingSplit;
    return {
      files: rest,
      view: null,
      ...(splitView ? { splitView: null } : {}),
      diff: diff || kept === "diff",
      pr: pr || kept === "pr",
      terminal: terminal || kept === "terminal",
      side: side || kept === "side",
      subagents: subagents || kept === "subagents",
      plan: plan || kept === "plan",
    };
  }
  if (splitView === key) {
    return { files: rest, view: view === key ? fileKey(rest[Math.min(index, rest.length - 1)]!) : view, splitView: null };
  }
  if (view === key && splitView) {
    const fallback = rest.map(fileKey).find((k) => k !== splitView);
    if (fallback) return { files: rest, view: fallback };
    return { files: rest, view: splitView, splitView: null };
  }
  return { files: rest, view: view === key ? fileKey(rest[Math.min(index, rest.length - 1)]!) : view };
}

function isTab(tab: Partial<OpenFile & WebTab> | null): boolean {
  if (tab?.url !== undefined) return !!webTabs() && isWebAddress(tab.url) && typeof tab.id === "string";
  return typeof tab?.messageId === "string" && typeof tab.path === "string";
}

export function readLayout(key: string): Layout {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (!value) return initial;
    return {
      diff: value.diff === true,
      pr: value.pr === true,
      terminal: value.terminal === true,
      side: value.side === true,
      subagents: value.subagents === true,
      plan: value.plan === true,
      width: Number.isFinite(value.width) ? value.width : initial.width,
      split: Number.isFinite(value.split) ? value.split : initial.split,
      selected: typeof value.selected === "string" ? value.selected : null,
      files: (Array.isArray(value.files) ? value.files : [])
        .filter(isTab)
        .slice(-MAX_FILES),
      view: typeof value.view === "string" ? value.view : null,
      splitView: typeof value.splitView === "string" ? value.splitView : null,
      splitRatio: clampSplitRatio(value.splitRatio),
    };
  } catch {
    return initial;
  }
}

// The parent is keyed by host and chat, so a switch never saves one chat's layout over another.
export function useChatPanels(host: string | null, sessionId: string) {
  const key = "gomsoon.panels:" + JSON.stringify([host, sessionId]);
  const [layout, setLayout] = useState(() => readLayout(key));
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(layout)); } catch { /* Storage may be disabled. */ }
  }, [key, layout]);
  const change = useCallback((patch: Partial<Layout> | ((previous: Layout) => Partial<Layout>)) => {
    setLayout(previous => ({ ...previous, ...(typeof patch === "function" ? patch(previous) : patch) }));
  }, []);
  return { layout, change };
}

export function Divider({ vertical = false, fromLeft = false, label, value, resize, collapse }: {
  vertical?: boolean;
  fromLeft?: boolean;
  label?: string;
  value: number;
  resize: (percent: number) => void;
  collapse?: (edge?: "start" | "end") => void;
}) {
  const beforeDrag = useRef(value);
  const update = (percent: number) => resize(clampSplitRatio(percent));
  const incKey = vertical ? (fromLeft ? "ArrowRight" : "ArrowLeft") : "ArrowDown";
  const decKey = vertical ? (fromLeft ? "ArrowLeft" : "ArrowRight") : "ArrowUp";
  return (
    <div
      className="va-divider"
      role="separator"
      tabIndex={0}
      aria-label={label ?? (vertical ? "Resize tools" : "Resize diff and terminal")}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-valuemin={MIN_SPLIT_RATIO} aria-valuemax={MAX_SPLIT_RATIO} aria-valuenow={value}
      onKeyDown={event => {
        if (vertical && (event.key === "Enter" || event.key === "Escape")) collapse?.("end");
        else if (event.key === incKey) update(value + 5);
        else if (event.key === decKey) update(value - 5);
        else return;
        event.preventDefault();
      }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault();
        beforeDrag.current = value;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const bounds = event.currentTarget.parentElement!.getBoundingClientRect();
        if (vertical) {
          const offset = fromLeft ? event.clientX - bounds.left : bounds.right - event.clientX;
          const remaining = bounds.right - event.clientX;
          if (!fromLeft && remaining < OUTER_COLLAPSE_PX) return;
          if (fromLeft && (offset < SPLIT_COLLAPSE_PX || remaining < SPLIT_COLLAPSE_PX)) return;
          update(100 * (offset / bounds.width));
        } else {
          update(100 * ((event.clientY - bounds.top) / bounds.height));
        }
      }}
      onPointerUp={event => {
        if (!vertical || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const bounds = event.currentTarget.parentElement!.getBoundingClientRect();
        const remaining = bounds.right - event.clientX;
        const offset = event.clientX - bounds.left;
        if (!fromLeft && remaining < OUTER_COLLAPSE_PX) {
          resize(beforeDrag.current);
          collapse?.("end");
        } else if (fromLeft && offset < SPLIT_COLLAPSE_PX) {
          resize(beforeDrag.current);
          collapse?.("start");
        } else if (fromLeft && remaining < SPLIT_COLLAPSE_PX) {
          resize(beforeDrag.current);
          collapse?.("end");
        }
      }}
    />
  );
}
