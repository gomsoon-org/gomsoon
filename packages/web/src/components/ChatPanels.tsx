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

const initial = {
  diff: false, pr: false, terminal: false, side: false, subagents: false, plan: false, width: 42, split: 50, selected: null as string | null,
  files: [] as OpenTab[],
  /** With files open one thing shows at a time: "diff", "pr", "terminal", "side", "subagents", "plan" or the key of a file or web page. */
  view: null as string | null,
};
type Layout = typeof initial;

/** What the panel shows while files are open, else null. */
export function activeView({ files, view }: Pick<Layout, "files" | "view">, tools: readonly string[]) {
  if (!files.length) return null;
  const known = view !== null && (tools.includes(view) || files.some(file => fileKey(file) === view));
  return known ? view : fileKey(files.at(-1)!);
}

export function openFile({ files }: Layout, file: OpenFile): Partial<Layout> {
  const key = fileKey(file);
  const known = files.some(other => fileKey(other) === key);
  return {
    files: known ? files.map(other => fileKey(other) === key ? file : other) : [...files, file].slice(-MAX_FILES),
    view: key,
  };
}

export function openWebTab({ files }: Layout, tab: WebTab): Partial<Layout> {
  const known = files.find(other => isWebTab(other) && other.url === tab.url);
  return known ? { files, view: fileKey(known) } : { files: [...files, tab].slice(-MAX_FILES), view: fileKey(tab) };
}

export function updateWebTab({ files }: Layout, key: string, change: Partial<WebTab>): Partial<Layout> {
  return { files: files.map(tab => isWebTab(tab) && fileKey(tab) === key ? { ...tab, ...change } : tab) };
}

export function closeFile({ files, view, diff, pr, terminal, side, subagents, plan }: Layout, key: string): Partial<Layout> {
  const index = files.findIndex(file => fileKey(file) === key);
  const rest = files.filter(file => fileKey(file) !== key);
  // The last file takes the tabs with it. A tool that was on view stays.
  if (!rest.length) {
    return {
      files: rest,
      view: null,
      diff: diff || view === "diff",
      pr: pr || view === "pr",
      terminal: terminal || view === "terminal",
      side: side || view === "side",
      subagents: subagents || view === "subagents",
      plan: plan || view === "plan",
    };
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

export function Divider({ vertical = false, value, resize, collapse }: {
  vertical?: boolean;
  value: number;
  resize: (percent: number) => void;
  collapse?: () => void;
}) {
  const beforeDrag = useRef(value);
  const update = (percent: number) => resize(Math.round(Math.max(20, Math.min(80, percent))));
  return (
    <div
      className="va-divider"
      role="separator"
      tabIndex={0}
      aria-label={vertical ? "Resize tools" : "Resize diff and terminal"}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-valuemin={20} aria-valuemax={80} aria-valuenow={value}
      onKeyDown={event => {
        if (vertical && (event.key === "Enter" || event.key === "Escape")) collapse?.();
        else if (event.key === (vertical ? "ArrowLeft" : "ArrowDown")) update(value + 5);
        else if (event.key === (vertical ? "ArrowRight" : "ArrowUp")) update(value - 5);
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
        const remaining = bounds.right - event.clientX;
        if (vertical && remaining < 120) return;
        update(100 * (vertical ? remaining / bounds.width : (event.clientY - bounds.top) / bounds.height));
      }}
      onPointerUp={event => {
        if (vertical && event.currentTarget.hasPointerCapture(event.pointerId) &&
            event.currentTarget.parentElement!.getBoundingClientRect().right - event.clientX < 120) {
          resize(beforeDrag.current);
          collapse?.();
        }
      }}
    />
  );
}
