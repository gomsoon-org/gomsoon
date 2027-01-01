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

function Viewer({ preview, close }: { preview: Preview; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const footer = useRef<HTMLElement>(null);
  const [active, setActive] = useState(preview.initial);
  const [zoom, setZoom] = useState(false);
  useBackHandler(true, close);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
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
  return createPortal(
    <dialog className="answer-viewer" ref={dialog} aria-label={preview.name} onCancel={close}>
      <header>
        <strong>{preview.name}</strong>
        <button type="button" onClick={() => setZoom(!zoom)}>{zoom ? "Fit" : "Zoom in"}</button>
        <button type="button" onClick={close}>Close</button>
      </header>
      <div className="answer-photo" onClick={() => setZoom(!zoom)}>
        <img className={zoom ? "enlarged" : ""} alt={preview.name + " " + active} src={preview.photos[active]} />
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
