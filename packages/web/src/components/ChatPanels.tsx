import { useCallback, useEffect, useRef, useState } from "react";

const initial = { diff: false, terminal: false, width: 42, split: 50, selected: null as string | null };
type Layout = typeof initial;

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
  const change = useCallback((patch: Partial<Layout>) => {
    setLayout(previous => ({ ...previous, ...patch }));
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
