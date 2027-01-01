import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useBackHandler } from "../lib/back-stack";
import { copyText, ICONS } from "./LinkMenu";
import { isIncomplete, trimPassage, type PassageReply } from "./passage-replies";
import "./passage-reply.css";

interface Passage {
  quote: string;
  range: Range;
  /** What the range held when it was read. New output can draw that part anew. */
  held: string;
}

/** Selection handles move in many small steps on a phone. */
const SETTLE_MS = 250;
const HIGHLIGHT = "gm-passage";

function selectedTexts(range: Range): Text[] {
  const top = range.commonAncestorContainer;
  if (top instanceof Text) return [top];
  const walker = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!range.intersectsNode(node)) continue;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.length;
    if (node.data.slice(from, to).trim()) texts.push(node);
  }
  return texts;
}

/** What is selected, if all of it is text of one agent reply. */
function readPassage(root: HTMLElement): Passage | null {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0).cloneRange();
  const texts = selectedTexts(range);
  const first = texts[0];
  const last = texts.at(-1);
  const quote = trimPassage(selection.toString());
  const message = first?.parentElement?.closest(".ws-msg-assistant");
  if (!first || !last || !quote || !message || !root.contains(message)) return null;
  if (!texts.every((text) => message.contains(text) && text.parentElement?.closest(".ws-markdown"))) return null;
  // A triple click also takes the start of the next block, which shows no text.
  if (range.startContainer !== first) range.setStart(first, 0);
  if (range.endContainer !== last) range.setEnd(last, last.length);
  return { quote, range, held: range.toString() };
}

/** Lets the user answer a selected passage of an agent reply, beside that passage. */
export function PassageReplies({ scroll, enabled, busy, writing, keep = false, onAdd }: {
  scroll: RefObject<HTMLElement | null>;
  enabled: boolean;
  busy: boolean;
  /** True while a reply is being written, so that new output does not scroll its passage away. */
  writing: RefObject<boolean>;
  /** Adds an unfinished reply to the draft when the chat leaves the screen. */
  keep?: boolean;
  onAdd: (reply: Pick<PassageReply, "quote" | "text">) => void;
}) {
  const [selected, setSelected] = useState<Passage | null>(null);
  const [target, setTarget] = useState<Passage | null>(null);
  // An open editor stays while the chat loads again, because it holds unsaved text.
  const open = target !== null;
  const typed = useRef("");
  const close = useCallback(() => {
    typed.current = "";
    setTarget(null);
  }, []);
  const leave = useRef(() => {});
  useLayoutEffect(() => {
    leave.current = () => {
      const text = typed.current.trim();
      typed.current = "";
      if (keep && target && text) onAdd({ quote: target.quote, text });
    };
  });
  useEffect(() => () => leave.current(), []);

  useLayoutEffect(() => {
    writing.current = open;
    return () => {
      writing.current = false;
    };
  }, [open, writing]);

  useEffect(() => {
    if (!enabled || open) {
      setSelected(null);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    let dragging = false;
    const settle = () => {
      clearTimeout(timer);
      // A tap on the buttons can end the selection first. They stay until that tap is handled.
      if (!dragging) timer = setTimeout(() => setSelected(scroll.current && readPassage(scroll.current)), SETTLE_MS);
    };
    const down = (event: PointerEvent) => {
      if (event.pointerType === "touch" || (event.target as Element).closest?.(".passage-tools")) return;
      dragging = true;
      clearTimeout(timer);
      setSelected(null);
    };
    const up = () => {
      if (!dragging) return;
      dragging = false;
      settle();
    };
    document.addEventListener("selectionchange", settle);
    window.addEventListener("pointerdown", down);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", settle);
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [enabled, open, scroll]);

  // The handles can have moved since the buttons were drawn, or the tap can have ended the selection.
  const current = () => {
    const now = scroll.current && readPassage(scroll.current);
    if (now || !selected) return now;
    return selected.range.startContainer.isConnected && selected.range.toString() === selected.held ? selected : null;
  };

  if (open) {
    return <PassageEditor passage={target} scroll={scroll} busy={busy || !enabled} typed={typed} onClose={close}
      onAdd={(text) => { onAdd({ quote: target.quote, text }); close(); }} />;
  }
  return enabled && selected && (
    <PassageTools passage={selected} scroll={scroll} onCopy={() => copyText((current() ?? selected).quote)} onReply={() => {
      const passage = current();
      if (!passage) return setSelected(null);
      setTarget(passage);
      getSelection()?.removeAllRanges();
    }} />
  );
}

function PassageTools({ passage, scroll, onCopy, onReply }: {
  passage: Passage;
  scroll: RefObject<HTMLElement | null>;
  onCopy: () => void;
  onReply: () => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const view = scroll.current!;
    const place = () => {
      const el = bar.current!;
      const text = passage.range.getBoundingClientRect();
      const seen = view.getBoundingClientRect();
      const origin = el.offsetParent?.getBoundingClientRect() ?? seen;
      // Leaves room for the selection handles, which hang below the text.
      const gap = window.matchMedia?.("(pointer: coarse)").matches ? 28 : 8;
      let top = text.bottom + gap;
      if (top + el.offsetHeight > seen.bottom) top = text.top - gap - el.offsetHeight;
      top = Math.max(seen.top + 8, Math.min(top, seen.bottom - el.offsetHeight - 8));
      const left = Math.max(seen.left + 8, Math.min(text.left, seen.right - el.offsetWidth - 8));
      el.style.top = `${top - origin.top}px`;
      el.style.left = `${left - origin.left}px`;
      el.style.visibility = text.bottom < seen.top || text.top > seen.bottom ? "hidden" : "";
    };
    place();
    view.addEventListener("scroll", place, { passive: true });
    window.addEventListener("resize", place);
    return () => {
      view.removeEventListener("scroll", place);
      window.removeEventListener("resize", place);
    };
  }, [passage, scroll]);
  return (
    // A press would otherwise move the focus and end the selection.
    <div ref={bar} className="passage-tools" role="toolbar" aria-label="Selected text"
      onMouseDown={(event) => event.preventDefault()}>
      <button type="button" onClick={onReply}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 3 2 7l4 4M2 7h7a5 5 0 0 1 5 5v1" />
        </svg>
        Reply
      </button>
      <button type="button" onClick={onCopy}>{ICONS.copy}Copy</button>
    </div>
  );
}

function PassageEditor({ passage, scroll, busy, typed, onAdd, onClose }: {
  passage: Passage;
  scroll: RefObject<HTMLElement | null>;
  busy: boolean;
  typed: RefObject<string>;
  onAdd: (text: string) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const typing = useRef(false);
  // The editor sits inside the message, which is drawn without knowing about it.
  const [slot] = useState(() => {
    const end = passage.range.endContainer.parentElement!;
    return {
      host: document.createElement("div"),
      block: end.closest("li, .ws-markdown > *")!,
      message: end.closest(".ws-msg-assistant")!,
    };
  });
  // A reply that is still being written can add text behind the editor or draw the block anew.
  useLayoutEffect(() => {
    const { host, block, message } = slot;
    if (!block.isConnected) {
      if (host.isConnected) return;
      (message.isConnected ? message : scroll.current!).append(host);
    } else if (block.matches("li")) {
      if (block.lastChild === host) return;
      block.append(host);
    } else {
      if (block.nextSibling === host) return;
      block.after(host);
    }
    // Leaving the page took the focus away without a blur event.
    if (typing.current) input.current?.focus({ preventScroll: true });
  });
  useLayoutEffect(() => {
    const highlights = typeof Highlight === "function" ? CSS.highlights : null;
    highlights?.set(HIGHLIGHT, new Highlight(passage.range));
    input.current!.focus({ preventScroll: true });
    const reveal = () => {
      if (slot.host.contains(document.activeElement)) slot.host.scrollIntoView({ block: "nearest" });
    };
    reveal();
    // The phone keyboard and a growing answer would otherwise push the buttons out of view.
    const observer = new ResizeObserver(reveal);
    observer.observe(scroll.current!);
    observer.observe(slot.host);
    return () => {
      observer.disconnect();
      highlights?.delete(HIGHLIGHT);
      slot.host.remove();
    };
  }, [passage, scroll, slot]);
  useBackHandler(true, onClose);
  const ready = Boolean(text.trim()) && !busy;
  return createPortal(
    <div className="passage-editor" role="group" aria-label="Reply to the selected text">
      <blockquote>{passage.quote}</blockquote>
      <textarea ref={input} aria-label="Reply" placeholder="Write a reply…" rows={2} value={text}
        onFocus={() => { typing.current = true; }}
        // The field stays the active one when only the window loses the focus.
        onBlur={(event) => { typing.current = document.activeElement === event.target; }}
        onChange={(event) => {
          typed.current = event.target.value;
          setText(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") onClose();
          else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            if (ready) onAdd(text.trim());
          } else return;
          event.preventDefault();
          event.stopPropagation();
        }} />
      <div className="passage-actions">
        <button type="button" className="ws-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="ws-btn primary" disabled={!ready} onClick={() => onAdd(text.trim())}>
          Add to draft
        </button>
      </div>
    </div>,
    slot.host,
  );
}

function focusAtEnd(field: HTMLTextAreaElement | null) {
  field?.focus();
  field?.setSelectionRange(field.value.length, field.value.length);
}

/** The pairs that go out with the next message. */
export function DraftReplies({ replies, disabled, onChange, onRemove }: {
  replies: readonly PassageReply[];
  disabled: boolean;
  onChange: (id: string, change: Partial<Pick<PassageReply, "quote" | "text">>) => void;
  onRemove: (id: string) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  if (!replies.length) return null;
  return (
    <ul className="passage-drafts" aria-label="Passage replies">
      {replies.map(({ id, quote, text }) => (
        <li key={id}>
          {editing === id ? (
            <div className="passage-fields">
              <textarea aria-label="Quote" rows={2} value={quote} readOnly={disabled}
                onChange={(event) => onChange(id, { quote: event.target.value })} />
              <textarea ref={focusAtEnd} aria-label="Reply" rows={2} value={text} readOnly={disabled}
                onChange={(event) => onChange(id, { text: event.target.value })} />
            </div>
          ) : (
            <div><blockquote>{quote}</blockquote><p>{text}</p></div>
          )}
          {isIncomplete({ id, quote, text }) && (
            <p className="passage-missing">Fill in the passage and your reply, or remove both.</p>
          )}
          <button type="button" aria-label={editing === id ? "Done editing" : "Edit reply"}
            onClick={() => setEditing(editing === id ? null : id)}>
            {editing === id ? "Done" : "Edit"}
          </button>
          <button type="button" aria-label="Remove reply" title="Remove" disabled={disabled}
            onClick={() => onRemove(id)}>
            {ICONS.stop}
          </button>
        </li>
      ))}
    </ul>
  );
}
