import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useBackHandler } from "../../lib/back-stack";

export function DraftPhoto({
  file,
  name,
  position,
  children,
}: {
  file: File;
  name: string;
  position: number;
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
          <PhotoViewer file={file} name={name} close={() => setOpen(false)} />,
          document.body
        )}
    </>
  );
}

function PhotoViewer({ file, name, close }: { file: File; name: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [failed, setFailed] = useState(false);
  const [aspect, setAspect] = useState(1);
  const [zoom, setZoom] = useState(1);
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null);
  const lastTap = useRef(0);
  useBackHandler(true, close);

  useLayoutEffect(() => {
    const modal = dialog.current!;
    const url = URL.createObjectURL(file);
    image.current!.src = url;
    modal.showModal();
    return () => {
      modal.close();
      URL.revokeObjectURL(url);
    };
  }, [file]);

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

  return (
    <dialog
      ref={dialog}
      className="reply-viewer att-viewer"
      aria-label={name}
      onCancel={close}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header>
        <button type="button" aria-label="Back to draft" onClick={close}>
          ←
        </button>
        <strong>{name}</strong>
        <button
          type="button"
          aria-label="Zoom out"
          disabled={failed || zoom === 1}
          onClick={() => changeZoom(zoom - 1)}
        >
          −
        </button>
        <output>{zoom * 100}%</output>
        <button
          type="button"
          aria-label="Zoom in"
          disabled={failed || zoom === 5}
          onClick={() => changeZoom(zoom + 1)}
        >
          +
        </button>
      </header>
      {failed && <p role="alert">Unable to open this image.</p>}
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
          if (failed || Math.hypot(start.x - event.clientX, start.y - event.clientY) > 6) return;
          if (lastTap.current && event.timeStamp - lastTap.current < 350) {
            changeZoom(zoom === 1 ? 2 : 1);
            lastTap.current = 0;
          } else lastTap.current = event.timeStamp;
        }}
      >
        <img
          ref={image}
          alt={name}
          hidden={failed}
          draggable={false}
          onLoad={(e) => setAspect(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight)}
          style={{
            width: `max(100%, min(${100 * zoom}cqw, ${100 * zoom * aspect}cqh))`,
            height: `max(100%, min(${100 * zoom}cqh, ${(100 * zoom) / aspect}cqw))`,
          }}
          onError={() => setFailed(true)}
        />
      </div>
    </dialog>
  );
}
