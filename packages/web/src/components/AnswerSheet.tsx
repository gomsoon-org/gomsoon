import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useBackHandler } from "../lib/back-stack";
import type { Sheet, Values } from "../lib/sheet";
import "./answer-sheet.css";

type Props = {
  sheet: Sheet;
  values: Values;
  onChange(id: string, value: Values[string]): void;
};

type Question = Sheet["questions"][number];
type Preview = { name: string; photos: Record<string, string>; initial: string };
type ViewTransform = { scale: number; x: number; y: number };

const MIN_SCALE = 1;
const MAX_SCALE = 6;
const QUICK_ZOOM_SCALE = 2.5;
const IDENTITY_VIEW: ViewTransform = { scale: 1, x: 0, y: 0 };

function clampNumber(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function clampView(
  view: ViewTransform,
  stage: HTMLElement | null,
  image: HTMLImageElement | null,
): ViewTransform {
  const scale = clampNumber(view.scale, MIN_SCALE, MAX_SCALE);
  if (scale <= MIN_SCALE) return IDENTITY_VIEW;
  const rect = stage?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return { scale, x: view.x || 0, y: view.y || 0 };
  }
  let rw = rect.width;
  let rh = rect.height;
  if (image && image.naturalWidth > 0 && image.naturalHeight > 0) {
    const imgAspect = image.naturalWidth / image.naturalHeight;
    const boxAspect = rect.width / rect.height;
    if (imgAspect > boxAspect) {
      rh = rect.width / imgAspect;
    } else {
      rw = rect.height * imgAspect;
    }
  }
  const maxX = Math.max(0, (rw * scale - rect.width) / 2);
  const maxY = Math.max(0, (rh * scale - rect.height) / 2);
  const x = clampNumber(view.x, -maxX, maxX);
  const y = clampNumber(view.y, -maxY, maxY);
  return { scale, x: x === 0 ? 0 : x, y: y === 0 ? 0 : y };
}

function Viewer({ preview, close }: { preview: Preview; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const footer = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [active, setActive] = useState(preview.initial);
  const [view, setView] = useState<ViewTransform>(IDENTITY_VIEW);
  const viewRef = useRef<ViewTransform>(IDENTITY_VIEW);
  const pointers = useRef<Map<number, { x: number; y: number }>>(new Map());
  const tapCandidate = useRef<{ id: number; startX: number; startY: number; moved: boolean } | null>(null);
  const lastTap = useRef<{ time: number; x: number; y: number } | null>(null);
  const zoomed = view.scale > MIN_SCALE;

  function applyView(next: ViewTransform) {
    const clamped = clampView(next, stageRef.current, imageRef.current);
    viewRef.current = clamped;
    setView(clamped);
  }

  function zoomAround(nextScale: number, clientX: number, clientY: number, prevClientX = clientX, prevClientY = clientY) {
    const current = viewRef.current;
    const clampedScale = clampNumber(nextScale, MIN_SCALE, MAX_SCALE);
    if (clampedScale <= MIN_SCALE) {
      applyView(IDENTITY_VIEW);
      return;
    }
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      applyView({ scale: clampedScale, x: current.x, y: current.y });
      return;
    }
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const prevFx = prevClientX - cx;
    const prevFy = prevClientY - cy;
    const nextFx = clientX - cx;
    const nextFy = clientY - cy;
    const ratio = clampedScale / current.scale;
    applyView({
      scale: clampedScale,
      x: nextFx - (prevFx - current.x) * ratio,
      y: nextFy - (prevFy - current.y) * ratio,
    });
  }

  useBackHandler(true, close);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    function onResize() {
      applyView(viewRef.current);
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    function onWheel(event: WheelEvent) {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const factor = Math.exp(-event.deltaY * 0.01);
        zoomAround(viewRef.current.scale * factor, event.clientX, event.clientY);
        return;
      }
      if (viewRef.current.scale > MIN_SCALE) {
        event.preventDefault();
        applyView({
          scale: viewRef.current.scale,
          x: viewRef.current.x - event.deltaX,
          y: viewRef.current.y - event.deltaY,
        });
      }
    }
    function preventGesture(event: Event) {
      event.preventDefault();
    }
    stage.addEventListener("wheel", onWheel, { passive: false });
    stage.addEventListener("gesturestart", preventGesture, { passive: false });
    stage.addEventListener("gesturechange", preventGesture, { passive: false });
    return () => {
      stage.removeEventListener("wheel", onWheel);
      stage.removeEventListener("gesturestart", preventGesture);
      stage.removeEventListener("gesturechange", preventGesture);
    };
  }, []);
  useEffect(() => {
    const candidates = Object.keys(preview.photos);
    if (candidates.length < 2) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      event.stopPropagation();
      const index = candidates.indexOf(active);
      const delta = event.key === "ArrowRight" ? 1 : -1;
      const nextIndex = index < 0 ? 0 : (index + delta + candidates.length) % candidates.length;
      setActive(candidates[nextIndex]!);
      if (footer.current?.contains(document.activeElement)) {
        footer.current.querySelectorAll<HTMLButtonElement>("button")[nextIndex]?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [preview, active]);

  function onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic or unsupported capture environments can ignore this.
    }
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size === 1) {
      tapCandidate.current = {
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
      };
    } else {
      tapCandidate.current = null;
    }
  }

  function onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const prev = pointers.current.get(event.pointerId);
    if (!prev) return;
    if (pointers.current.size >= 2) {
      const entries = [...pointers.current.entries()];
      const [idA, prevA] = entries[0]!;
      const [idB, prevB] = entries[1]!;
      pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (event.pointerId !== idA && event.pointerId !== idB) return;
      const nextA = pointers.current.get(idA)!;
      const nextB = pointers.current.get(idB)!;
      const prevDist = Math.hypot(prevB.x - prevA.x, prevB.y - prevA.y);
      const nextDist = Math.hypot(nextB.x - nextA.x, nextB.y - nextA.y);
      if (prevDist > 0 && nextDist > 0) {
        const prevMidX = (prevA.x + prevB.x) / 2;
        const prevMidY = (prevA.y + prevB.y) / 2;
        const nextMidX = (nextA.x + nextB.x) / 2;
        const nextMidY = (nextA.y + nextB.y) / 2;
        zoomAround(viewRef.current.scale * (nextDist / prevDist), nextMidX, nextMidY, prevMidX, prevMidY);
      }
      return;
    }
    const dx = event.clientX - prev.x;
    const dy = event.clientY - prev.y;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (tapCandidate.current?.id === event.pointerId && !tapCandidate.current.moved) {
      if (Math.hypot(event.clientX - tapCandidate.current.startX, event.clientY - tapCandidate.current.startY) > 6) {
        tapCandidate.current.moved = true;
      }
    }
    if (viewRef.current.scale > MIN_SCALE) {
      applyView({
        scale: viewRef.current.scale,
        x: viewRef.current.x + dx,
        y: viewRef.current.y + dy,
      });
    }
  }

  function releasePointer(pointerId: number, checkTap: boolean, clientX: number, clientY: number) {
    pointers.current.delete(pointerId);
    if (checkTap && pointers.current.size === 0 && tapCandidate.current?.id === pointerId && !tapCandidate.current.moved) {
      const now = performance.now();
      const prevTap = lastTap.current;
      if (prevTap && now - prevTap.time < 350 && Math.hypot(clientX - prevTap.x, clientY - prevTap.y) < 30) {
        lastTap.current = null;
        if (viewRef.current.scale > MIN_SCALE) {
          applyView(IDENTITY_VIEW);
        } else {
          zoomAround(QUICK_ZOOM_SCALE, clientX, clientY);
        }
      } else {
        lastTap.current = { time: now, x: clientX, y: clientY };
      }
    }
    if (pointers.current.size === 0) {
      tapCandidate.current = null;
    }
  }

  return createPortal(
    <dialog className="answer-viewer" ref={dialog} aria-label={preview.name} onCancel={close}>
      <header>
        <strong>{preview.name}</strong>
        <button
          type="button"
          onClick={() => applyView(zoomed ? IDENTITY_VIEW : { scale: QUICK_ZOOM_SCALE, x: 0, y: 0 })}
        >
          {zoomed ? "Fit" : "Zoom in"}
        </button>
        <button type="button" onClick={close}>Close</button>
      </header>
      <div
        ref={stageRef}
        className="answer-photo"
        data-zoomed={zoomed}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={event => releasePointer(event.pointerId, true, event.clientX, event.clientY)}
        onPointerCancel={event => releasePointer(event.pointerId, false, event.clientX, event.clientY)}
        onLostPointerCapture={event => releasePointer(event.pointerId, false, event.clientX, event.clientY)}
      >
        <img
          ref={imageRef}
          className={zoomed ? "enlarged" : ""}
          alt={preview.name + " " + active}
          src={preview.photos[active]}
          draggable={false}
          onLoad={() => applyView(viewRef.current)}
          style={{
            transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`,
          }}
        />
      </div>
      <footer ref={footer}>
        {Object.keys(preview.photos).map(key =>
          <button key={key} type="button" aria-pressed={active === key} onClick={() => setActive(key)}>{key}</button>,
        )}
      </footer>
    </dialog>,
    document.body,
  );
}

function SheetQuestion({ question, value, onChange }: {
  question: Question; value?: Values[string]; onChange: Props["onChange"];
}) {
  const { id, title, body, options, screens, recommendation } = question;
  const picks = screens.filter(screen => screen.pick);
  const choices = Array.from({ length: picks.length || (options.length ? 1 : 0) }, (_, i) => value?.choices[i] ?? "");
  const note = value?.note ?? "";
  const [preview, setPreview] = useState<Preview>();
  const status = value?.sent ? "Sent" : "In draft";

  function pick(key: string, index?: number) {
    const pressed = index === undefined ? choices.every(choice => choice === key) : choices[index] === key;
    const label = index === undefined ? "All " + key : key;
    return (
      <button key={key} type="button" aria-pressed={pressed} onClick={() => {
        const next = choices.map((choice, i) => index === undefined || i === index ? (pressed ? "" : key) : choice);
        onChange(id, { choices: next, note });
      }}>
        {pressed && "✓ "}{label}
      </button>
    );
  }

  return (
    <span className="answer-question" role="group" aria-label={id + " " + title}>
      <span className="answer-line">
        <strong>{id} {title}</strong>
        {screens.length > 0 && <small>{picks.length > 1 && choices.filter(Boolean).length + " / " + picks.length + " · "}Tap to zoom</small>}
        {(value?.sent || note || choices.some(Boolean)) && <small className="answer-status">{status}</small>}
      </span>
      {body && <span className="answer-text">{body}</span>}
      {options.map(option => (
        <span key={option.key} className="answer-option">
          {!picks.length ? pick(option.key, 0) : <strong>{option.key}</strong>}
          <span>{option.label}{option.description && <span className="answer-text">{option.description}</span>}</span>
        </span>
      ))}
      {picks.length > 1 && <span className="answer-row">{options.map(option => pick(option.key))}</span>}
      {screens.map((screen, i) => {
        const index = picks.indexOf(screen);
        const name = screen.name || title;
        const currentKey = Object.hasOwn(screen.images, "Current") ? "Current image (reference)" : "Current";
        const photos: Record<string, string> = screen.current
          ? { [currentKey]: screen.current, ...screen.images }
          : screen.images;
        function thumbnail(key: string) {
          return photos[key] && (
            <button type="button" className="answer-thumbnail" aria-label={`View ${name} ${key}`}
              onClick={() => setPreview({ name, photos, initial: key })}>
              <img alt={name + " " + key} src={photos[key]} loading="lazy" decoding="async" />
            </button>
          );
        }
        return (
          <span key={i} role="group" aria-label={name} className="answer-screen">
            <span className="answer-line">
              <strong>{screen.name}</strong>
              {choices[index] && <small className="answer-status">{choices[index]} · {status}</small>}
            </span>
            {screen.current && <span className="answer-current">Current{thumbnail(currentKey)}</span>}
            {(screen.pick || Object.keys(screen.images).length > 0) && <span className="answer-row">
              {options.map(({ key }) => (
                <span key={key} className="answer-cell">
                  {thumbnail(key) || <span>No image</span>}
                  {screen.pick ? pick(key, index) : <strong>{key}</strong>}
                </span>
              ))}
            </span>}
          </span>
        );
      })}
      {recommendation && <span className="answer-text">{recommendation}</span>}
      <textarea rows={2} aria-label={id + " note"} placeholder="Add a note…"
        value={note} onChange={event => onChange(id, { choices, note: event.target.value })} />
      {preview && <Viewer preview={preview} close={() => setPreview(undefined)} />}
    </span>
  );
}

export function AnswerSheet({ sheet, values, onChange }: Props) {
  return (
    <span className="answer-sheet" onClick={event => event.stopPropagation()}>
      {sheet.title && <strong>{sheet.title}</strong>}
      {sheet.questions.map(question =>
        <SheetQuestion key={question.id} question={question} value={values[question.id]} onChange={onChange} />,
      )}
    </span>
  );
}
