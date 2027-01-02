import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useBackHandler } from "../../lib/back-stack";

export type PhotoSource = File | ((signal: AbortSignal) => Promise<Blob>);

export function DraftPhoto({
  source,
  name,
  position,
  backLabel = "Back to draft",
  children,
}: {
  source: PhotoSource;
  name: string;
  position: number;
  backLabel?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="att-preview"
        aria-label={`Preview ${name}, attachment ${position}`}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {children}
      </button>
      {open &&
        createPortal(
          <PhotoViewer
            source={source}
            name={name}
            backLabel={backLabel}
            close={() => setOpen(false)}
          />,
          document.body
        )}
    </>
  );
}

function PhotoViewer({
  source,
  name,
  backLabel,
  close,
}: {
  source: PhotoSource;
  name: string;
  backLabel: string;
  close: () => void;
}) {
  const isFile = source instanceof File;
  const dialog = useRef<HTMLDialogElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">(isFile ? "ready" : "loading");
  const [attempt, setAttempt] = useState(0);
  const [aspect, setAspect] = useState(1);
  const [zoom, setZoom] = useState(1);
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null);
  const lastTap = useRef(0);
  useBackHandler(true, close);

  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => {
      modal.close();
    };
  }, []);

  const file = isFile ? source : undefined;
  const loaderRef = useRef(isFile ? undefined : source);
  loaderRef.current = isFile ? undefined : source;

  useLayoutEffect(() => {
    let url: string | null = null;
    if (file) {
      url = URL.createObjectURL(file);
      image.current!.src = url;
      setStatus("ready");
      return () => {
        if (url) URL.revokeObjectURL(url);
      };
    }
    const controller = new AbortController();
    setStatus("loading");
    void loaderRef.current!(controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        if (image.current) image.current.src = url;
        setStatus("ready");
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus("failed");
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [file, attempt]);

  // Preserve the centre of the visible area when stepping through zoom levels.
  const stage = useRef<HTMLDivElement>(null);
  const offset = useRef({ x: 0, y: 0 });
  function changeZoom(next: number) {
    const area = stage.current!;
    offset.current = {
      x: (area.scrollLeft - (area.scrollWidth - area.clientWidth) / 2) / zoom,
      y: (area.scrollTop - (area.scrollHeight - area.clientHeight) / 2) / zoom,
    };
    setZoom(next);
  }
  useLayoutEffect(() => {
    const area = stage.current!;
    const centerX = (area.scrollWidth - area.clientWidth) / 2;
    const centerY = (area.scrollHeight - area.clientHeight) / 2;
    area.scrollLeft = centerX + offset.current.x * zoom;
    area.scrollTop = centerY + offset.current.y * zoom;
  }, [zoom]);

  const notReady = status !== "ready";

  return (
    <dialog
      ref={dialog}
      className="reply-viewer att-viewer"
      aria-label={name}
      onCancel={close}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header>
        <button type="button" aria-label={backLabel} onClick={close}>
          ←
        </button>
        <strong>{name}</strong>
        <button
          type="button"
          aria-label="Zoom out"
          disabled={notReady || zoom === 1}
          onClick={() => changeZoom(zoom - 1)}
        >
          −
        </button>
        <output>{zoom * 100}%</output>
        <button
          type="button"
          aria-label="Zoom in"
          disabled={notReady || zoom === 5}
          onClick={() => changeZoom(zoom + 1)}
        >
          +
        </button>
      </header>
      {status === "loading" && (
        <div className="att-viewer-status" role="status">
          Loading image…
        </div>
      )}
      {status === "failed" && (
        <div className="att-viewer-error" role="alert">
          <p>Unable to open this image.</p>
          {!isFile && (
            <button
              type="button"
              className="att-viewer-retry"
              onClick={() => setAttempt((n) => n + 1)}
            >
              Retry
            </button>
          )}
        </div>
      )}
      <div
        ref={stage}
        className="att-stage"
        data-zoomed={zoom > 1}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          const area = event.currentTarget;
          area.setPointerCapture(event.pointerId);
          drag.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            left: area.scrollLeft,
            top: area.scrollTop,
          };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start?.id !== event.pointerId) return;
          event.currentTarget.scrollLeft = start.left + start.x - event.clientX;
          event.currentTarget.scrollTop = start.top + start.y - event.clientY;
        }}
        onLostPointerCapture={(event) => {
          if (drag.current?.id === event.pointerId) drag.current = null;
        }}
        onPointerUp={(event) => {
          const start = drag.current;
          if (start?.id !== event.pointerId) return;
          drag.current = null;
          if (notReady || Math.hypot(start.x - event.clientX, start.y - event.clientY) > 6) return;
          if (lastTap.current && event.timeStamp - lastTap.current < 350) {
            changeZoom(zoom === 1 ? 2 : 1);
            lastTap.current = 0;
          } else lastTap.current = event.timeStamp;
        }}
      >
        <img
          ref={image}
          alt={name}
          hidden={notReady}
          draggable={false}
          onLoad={(e) => setAspect(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight)}
          style={{
            width: `max(100%, min(${100 * zoom}cqw, ${100 * zoom * aspect}cqh))`,
            height: `max(100%, min(${100 * zoom}cqh, ${(100 * zoom) / aspect}cqw))`,
          }}
          onError={() => setStatus("failed")}
        />
      </div>
    </dialog>
  );
}
