import { useEffect, useRef, useState, type ReactNode } from "react";

const storageKey = "gomsoon.desktopSidebarWidth";
const defaultWidth = 264;
const minWidth = 200;
const maxWidth = 600;
const minChatWidth = 400;

export function readSidebarWidth() {
  try {
    const width = Number(localStorage.getItem(storageKey));
    if (width >= minWidth && width <= maxWidth) return width;
  } catch {
    // Storage may be disabled in the browser.
  }
  return defaultWidth;
}

export function visibleSidebarWidth(width: number, viewportWidth: number) {
  return Math.max(minWidth, Math.min(width, maxWidth, viewportWidth - minChatWidth));
}

export function DesktopSidebar({ children }: { children: ReactNode }) {
  const [preferred, setPreferred] = useState(readSidebarWidth);
  const [viewport, setViewport] = useState(() => typeof window === "undefined" ? 0 : window.innerWidth);
  const [preview, setPreview] = useState<number | null>(null);
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const width = visibleSidebarWidth(preview ?? preferred, viewport);
  const maximum = visibleSidebarWidth(maxWidth, viewport);

  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);

  function save(next: number) {
    setPreferred(next);
    try {
      localStorage.setItem(storageKey, String(next));
    } catch {
      // Keep the preference in memory when storage is unavailable.
    }
  }

  return (
    <div className="app-desktop-sidebar" style={{ width }}>
      {children}
      <div
        className="sb-resizer"
        role="separator"
        aria-label="Resize sidebar"
        aria-orientation="vertical"
        aria-valuemin={minWidth}
        aria-valuemax={maximum}
        aria-valuenow={width}
        tabIndex={0}
        data-dragging={preview !== null}
        onPointerDown={(e) => {
          if (e.button !== 0 || !e.isPrimary || drag.current) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { id: e.pointerId, x: e.clientX, width };
          setPreview(width);
        }}
        onPointerMove={(e) => {
          const start = drag.current;
          if (start?.id === e.pointerId) {
            setPreview(Math.round(start.width + e.clientX - start.x));
          }
        }}
        onPointerUp={(e) => {
          const start = drag.current;
          if (start?.id !== e.pointerId) return;
          const next = visibleSidebarWidth(Math.round(start.width + e.clientX - start.x), viewport);
          if (next !== start.width) save(next);
        }}
        onLostPointerCapture={(e) => {
          if (drag.current?.id !== e.pointerId) return;
          drag.current = null;
          setPreview(null);
        }}
        onDoubleClick={() => save(defaultWidth)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          save(visibleSidebarWidth(width + (e.key === "ArrowLeft" ? -10 : 10), viewport));
        }}
      />
    </div>
  );
}
