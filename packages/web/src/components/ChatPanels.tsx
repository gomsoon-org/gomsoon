import { useCallback, useEffect, useRef, useState } from "react";

/** A file from a reply, open in the side panel. Its link names the version it found last. */
export type OpenFile = { messageId: string; path: string; version?: string };
export const fileKey = ({ messageId, path }: OpenFile) => JSON.stringify([messageId, path]);
const MAX_FILES = 8;

const initial = {
  diff: false, terminal: false, width: 42, split: 50, selected: null as string | null,
  files: [] as OpenFile[],
  /** With files open one thing shows at a time: "diff", "terminal" or the key of a file. */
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

export function closeFile({ files, view, diff, terminal }: Layout, key: string): Partial<Layout> {
  const index = files.findIndex(file => fileKey(file) === key);
  const rest = files.filter(file => fileKey(file) !== key);
  // The last file takes the tabs with it. A tool that was on view stays.
  if (!rest.length) return { files: rest, view: null, diff: diff || view === "diff", terminal: terminal || view === "terminal" };
  return { files: rest, view: view === key ? fileKey(rest[Math.min(index, rest.length - 1)]!) : view };
}

export function readLayout(key: string): Layout {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (!value) return initial;
    return {
      diff: value.diff === true,
      terminal: value.terminal === true,
      width: Number.isFinite(value.width) ? value.width : initial.width,
      split: Number.isFinite(value.split) ? value.split : initial.split,
      selected: typeof value.selected === "string" ? value.selected : null,
      files: (Array.isArray(value.files) ? value.files : [])
        .filter((file: OpenFile | null) => typeof file?.messageId === "string" && typeof file.path === "string")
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
