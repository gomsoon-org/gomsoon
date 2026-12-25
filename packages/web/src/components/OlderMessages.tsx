import { useEffect, useRef, useState } from "react";

/** How far above the first message on screen the next part is asked for, to have it in time. */
const LOAD_AHEAD_PX = 300;

export type OlderState = "idle" | "loading" | "failed";

/** The top of a chat of which a paired Mac holds more. Loads it when it comes near the screen. */
export function OlderMessages({
  front,
  paused,
  onLoad,
}: {
  /** Changes when something was put before the messages, which leads to the next part. */
  front: string;
  /** The chat itself is still on its way. */
  paused: boolean;
  onLoad: () => Promise<void>;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<OlderState>("idle");
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;

  const load = () => {
    setState("loading");
    onLoadRef.current().then(
      () => setState("idle"),
      () => setState("failed"),
    );
  };

  const waiting = state === "idle" && !paused;
  useEffect(() => {
    const row = rowRef.current;
    if (!row || !waiting) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.at(-1)?.isIntersecting) load();
      },
      { root: row.closest(".ws-scroll"), rootMargin: `${LOAD_AHEAD_PX}px 0px 0px 0px` },
    );
    observer.observe(row);
    return () => observer.disconnect();
  }, [front, waiting]);

  return (
    <div ref={rowRef} className="ws-older">
      <OlderMessagesView state={state} onRetry={load} />
    </div>
  );
}

export function OlderMessagesView({ state, onRetry }: { state: OlderState; onRetry: () => void }) {
  if (state === "failed") {
    return (
      <>
        <span role="alert">Could not load earlier messages.</span>
        <button type="button" className="ws-btn" onClick={onRetry}>
          Try again
        </button>
      </>
    );
  }
  return (
    <>
      {state === "loading" && <span className="ws-spinner" aria-hidden="true" />}
      <span role="status">{state === "loading" ? "Loading earlier messages…" : ""}</span>
    </>
  );
}
