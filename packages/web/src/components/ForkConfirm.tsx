import { useEffect, useId, useRef, useState } from "react";
import type { ChatMessage, ChatSessionState, ForkPreview } from "@gomsoon/protocol";
import { forkChat, previewChatFork } from "../api";
import { useBackHandler } from "../lib/back-stack";
import { ForkIcon } from "../sidebar/SidebarIcons";
import { formatSize } from "./attachments/summary";

/** Takes the app to a fork. `stillHere` is false once the user has left the chat it was made from. */
export type OnForked = (session: ChatSessionState, stillHere: () => boolean) => Promise<void>;

// crypto.randomUUID is missing on plain-HTTP pages; getRandomValues is not.
function forkRequestId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const samePreview = (a: ForkPreview, b: ForkPreview) =>
  (["kind", "commit", "fallback", "bytes", "excluded"] as const).every((key) => a[key] === b[key]);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function PreviewDetails({ preview, title }: { preview: ForkPreview; title: string }) {
  if (preview.kind === "git") {
    return (<>
      <div className="ws-fork-data">
        <b>New worktree</b>
        {preview.commit && (
          <div>
            Starting commit <code>{preview.commit.slice(0, 7)}</code>
            {" · "}{preview.fallback ? "Current HEAD" : "Saved at this message"}
          </div>
        )}
      </div>
      <p className={preview.fallback ? "ws-fork-warn" : undefined}>
        {preview.fallback && "Using the current commit because no earlier snapshot is available. "}
        Local edits and untracked files stay behind. Files listed in .worktreeinclude and approved setup commands still apply.
      </p>
    </>);
  }
  const size = [
    preview.bytes !== undefined && formatSize(preview.bytes),
    preview.excluded ? `${preview.excluded} ${preview.excluded === 1 ? "item" : "items"} not copied` : false,
  ].filter(Boolean).join(" · ");
  return (<>
    <div className="ws-fork-data">
      <b>{preview.fallback ? "Copy current folder" : "Copy saved folder"}</b>
      <div>{title} → {title} · Fork</div>
      {size && <div>{size}</div>}
    </div>
    {preview.fallback && (
      <p className="ws-fork-warn">
        No saved version for this message. The copy includes later edits and hidden files. Check for
        sensitive files before continuing.
      </p>
    )}
  </>);
}

/** Asks before forking, below the message the fork would end with. */
export function ForkConfirm({ sessionId, title, message, onForked, onClose }: {
  sessionId: string;
  title: string;
  message: ChatMessage;
  onForked: OnForked;
  onClose: () => void;
}) {
  const [preview, setPreview] = useState<ForkPreview | null>(null);
  const [busy, setBusy] = useState<"reading" | "creating" | null>("reading");
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  // One for as long as the question is open, so that a retry cannot make a second fork.
  const requestId = useRef<string | null>(null);
  const shown = useRef(true);
  const card = useRef<HTMLElement>(null);
  const titleId = useId();

  const cancel = () => {
    if (busy !== "creating") onClose();
  };
  useBackHandler(true, cancel);

  const read = async () => {
    setBusy("reading");
    setError(null);
    setChanged(false);
    try {
      const retry = requestId.current && preview
        ? { messageId: message.id, requestId: requestId.current, preview } : undefined;
      const next = await previewChatFork(sessionId, message.id, retry);
      setPreview(next);
      return next;
    } catch (err) {
      setError(errorText(err));
      return null;
    } finally {
      setBusy(null);
    }
  };

  const create = async (from: ForkPreview) => {
    setBusy("creating");
    setError(null);
    setChanged(false);
    try {
      requestId.current ??= forkRequestId();
      const session = await forkChat(sessionId, { messageId: message.id, requestId: requestId.current, preview: from });
      await onForked(session, () => shown.current);
      if (shown.current) onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  // What was confirmed may no longer hold after a failure, so it is read again first.
  const retry = async () => {
    const confirmed = preview;
    const next = await read();
    if (!next || !confirmed || !shown.current) return;
    if (samePreview(confirmed, next)) await create(next);
    else setChanged(true);
  };

  useEffect(() => {
    shown.current = true;
    card.current?.focus({ preventScroll: true });
    void read();
    return () => {
      shown.current = false;
    };
  }, []);
  useEffect(() => {
    card.current?.scrollIntoView?.({ block: "nearest" });
  }, [preview, error]);

  return (
    <section ref={card} className="ws-fork-card" aria-labelledby={titleId} tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }}>
      <strong id={titleId}><ForkIcon size={17} /> Fork from this message?</strong>
      <p>
        Keep the conversation through this {message.role === "user" ? "message" : "reply"}. Later
        messages stay in the original chat.
      </p>
      {preview ? <PreviewDetails preview={preview} title={title} />
        : busy && <p role="status">Checking what to fork…</p>}
      {changed && (
        <p className="ws-fork-warn" role="status">
          The starting point changed. Check it and create the fork again.
        </p>
      )}
      {error && <p className="ws-fork-error" role="alert">{error}</p>}
      <div className="ws-fork-actions">
        <button type="button" className="ws-btn" disabled={busy === "creating"} onClick={onClose}>Cancel</button>
        {error ? (
          <button type="button" className="ws-btn primary" onClick={() => void retry()}>Try again</button>
        ) : preview && (
          <button type="button" className="ws-btn primary" disabled={busy !== null}
            onClick={() => void create(preview)}>
            {busy === "creating" ? "Creating fork…" : "Create fork"}
          </button>
        )}
      </div>
    </section>
  );
}
