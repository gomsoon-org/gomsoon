import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { createPortal } from "react-dom";
import {
  currentMatch,
  findMatches,
  olderToLoad,
  stepMatch,
  transcripts,
  type TranscriptSource,
} from "../components/transcript-find";
import { useBackHandler } from "../lib/back-stack";
import "./find.css";

export interface FindInChatProps {
  /** The chat that is selected. */
  sessionId: string | null;
  /** A new `nonce` starts the search over. */
  request: { sessionId: string; query: string; messageId?: string; nonce: number } | null;
  onResults: () => void;
  onClose: () => void;
}

export interface FindBarViewProps {
  label?: string;
  query: string;
  /** Counted from 1, or 0 while no match is chosen. */
  position: number;
  total: number;
  /** Every older message of the chat has been searched. */
  complete: boolean;
  failed: boolean;
  inputRef?: Ref<HTMLInputElement>;
  onQueryChange: (query: string) => void;
  onPrevious: () => void;
  onNext: () => void;
  /** For a search that can fail. */
  onRetry?: () => void;
  onClose: () => void;
  /** Only for a chat that was opened from a search result. */
  onResults?: () => void;
}

export function FindBarView({
  label = "Find in chat",
  query,
  position,
  total,
  complete,
  failed,
  inputRef,
  onQueryChange,
  onPrevious,
  onNext,
  onRetry,
  onClose,
  onResults,
}: FindBarViewProps) {
  let count = "";
  if (position) count = `${position} of ${total}${complete ? "" : "+"}`;
  else if (query.trim() && !failed) count = complete ? "No matches" : "Searching…";

  return (
    <div className="gm-find" role="search">
      {onResults && (
        <button type="button" className="ws-btn" onClick={onResults}>
          ← Results
        </button>
      )}
      <input
        ref={inputRef}
        type="text"
        enterKeyHint="search"
        aria-label={label}
        placeholder={label}
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          // Enter also ends the composing of a letter.
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (event.shiftKey) onPrevious();
          else onNext();
        }}
      />
      <span className="gm-find-count" role="status">
        {count}
      </span>
      <button type="button" className="ws-btn" aria-label="Previous match" disabled={!total} onClick={onPrevious}>
        ↑
      </button>
      <button type="button" className="ws-btn" aria-label="Next match" disabled={!total} onClick={onNext}>
        ↓
      </button>
      <button type="button" className="ws-btn" aria-label="Close find" onClick={onClose}>
        ×
      </button>
      {failed && (
        <div className="gm-find-failed">
          <span role="alert">Could not load earlier messages.</span>
          <button type="button" className="ws-btn" onClick={onRetry}>
            Retry
          </button>
        </div>
      )}
    </div>
  );
}

function FindSession({
  request,
  onResults,
  onClose,
}: Pick<FindInChatProps, "onResults" | "onClose"> & { request: NonNullable<FindInChatProps["request"]> }) {
  const read = () => transcripts.get(request.sessionId);
  const source = useSyncExternalStore(transcripts.subscribe, read, read);
  const [search, setSearch] = useState(() => ({
    query: request.query,
    targetId: request.messageId ?? null,
    chosen: request.messageId ?? null,
  }));
  const { query, targetId, chosen } = search;
  const [failed, setFailed] = useState(false);
  /** Counts the moves, so that moving to the same message scrolls back to it. */
  const [move, setMove] = useState(0);

  const messages = source?.messages;
  const matches = useMemo(() => findMatches(messages ?? [], query, targetId), [messages, query, targetId]);
  const complete = source !== undefined && !source.hasOlderMessages && !source.loading;
  const current = currentMatch(matches, chosen, targetId, complete);
  const surface = source?.surface ?? null;

  // Kept, so that what arrives later does not move the reader.
  useEffect(() => {
    if (current && current !== chosen) setSearch((previous) => ({ ...previous, chosen: current }));
  }, [current, chosen]);

  const asked = useRef<{ view: TranscriptSource["reveal"]; front: string } | null>(null);
  const wanted = query.trim() !== "" || targetId !== null;
  useEffect(() => {
    if (!source || failed) return;
    const front = olderToLoad(source, wanted, asked.current?.view === source.reveal ? asked.current.front : null);
    if (front === null) return;
    asked.current = { view: source.reveal, front };
    source.loadOlder().catch(() => setFailed(true));
  }, [source, wanted, failed]);

  const latest = useRef(source);
  latest.current = source;
  const message = messages?.find((m) => m.id === current);
  const scrolled = useRef<{ surface: HTMLElement | null; key: string } | null>(null);
  useEffect(() => {
    const view = latest.current;
    if (!view || !message) return;
    const key = JSON.stringify([message.id, query, move]);
    const scroll = scrolled.current?.key !== key || scrolled.current.surface !== surface;
    scrolled.current = { surface, key };
    return view.reveal(message.id, query, scroll);
  }, [message, query, move, surface]);

  const step = (delta: 1 | -1) => {
    if (!matches.length) return;
    setSearch((previous) => ({ ...previous, chosen: stepMatch(matches, current, delta) }));
    setMove((count) => count + 1);
  };

  const actions = useRef({ step, onClose });
  actions.current = { step, onClose };
  const visible = surface !== null;
  useEffect(() => {
    if (!visible) return;
    const next = () => actions.current.step(1);
    const previous = () => actions.current.step(-1);
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      actions.current.onClose();
    };
    window.addEventListener("gm-find-next", next);
    window.addEventListener("gm-find-prev", previous);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("gm-find-next", next);
      window.removeEventListener("gm-find-prev", previous);
      window.removeEventListener("keydown", escape);
    };
  }, [visible]);
  useBackHandler(visible, onClose);

  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // A search result is there to be read, so no keyboard comes up over it.
    if (!surface || request.messageId) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [surface, request.messageId]);

  if (!surface) return null;
  return createPortal(
    <FindBarView
      query={query}
      position={current ? matches.indexOf(current) + 1 : 0}
      total={matches.length}
      complete={complete}
      failed={failed}
      inputRef={inputRef}
      // Another query is no longer about the message of the search result.
      onQueryChange={(next) => setSearch({ query: next, targetId: null, chosen: null })}
      onPrevious={() => step(-1)}
      onNext={() => step(1)}
      onRetry={() => {
        asked.current = null;
        setFailed(false);
      }}
      onClose={onClose}
      onResults={request.messageId ? onResults : undefined}
    />,
    surface,
  );
}

/** Find in the selected chat. Mounted once; the chat on screen tells it what it holds. */
export function FindInChat({ sessionId, request, onResults, onClose }: FindInChatProps) {
  const openedFor = useRef<number | null>(null);
  useEffect(() => {
    if (!request) return;
    if (sessionId === request.sessionId) openedFor.current = request.nonce;
    // The reader went to another chat, which ends the search.
    else if (openedFor.current === request.nonce) onClose();
  }, [sessionId, request, onClose]);

  if (!request || sessionId !== request.sessionId) return null;
  return (
    <FindSession
      key={JSON.stringify([request.sessionId, request.nonce])}
      request={request}
      onResults={onResults}
      onClose={onClose}
    />
  );
}
