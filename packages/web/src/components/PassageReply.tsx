import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useBackHandler } from "../lib/back-stack";
import { copyText, ICONS } from "./LinkMenu";
import { isIncomplete, trimPassage, type PassageAnchor, type PassageReply } from "./passage-replies";
import "./passage-reply.css";

interface Passage {
  quote: string;
  range: Range;
  /** What the range held when it was read. New output can draw that part anew. */
  held: string;
  anchor?: PassageAnchor;
}

export interface JumpRequest {
  id: string;
  seq: number;
}

/** Selection handles move in many small steps on a phone. */
const SETTLE_MS = 250;
const HIGHLIGHT = "gm-passage";
const SAVED_HIGHLIGHT = "gm-passage-saved";
const FOCUS_HIGHLIGHT = "gm-passage-focus";
export const FOCUS_MS = 1200;

function scrollBehavior(): ScrollBehavior {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

function toReplyPayload(passage: Passage, text: string): Pick<PassageReply, "quote" | "text" | "anchor"> {
  return passage.anchor ? { quote: passage.quote, text, anchor: passage.anchor } : { quote: passage.quote, text };
}

function contentTexts(message: Element): Text[] {
  const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const parent = node.parentElement;
    if (
      !parent?.closest(".ws-markdown") ||
      parent.closest(".ws-code-head, .passage-editor, .ws-tool-activity, [hidden], details:not([open])")
    ) {
      continue;
    }
    texts.push(node);
  }
  return texts;
}

function measureAnchor(message: Element, range: Range): PassageAnchor | null {
  const messageId = message.getAttribute("data-message-id");
  if (!messageId) return null;
  let offset = 0;
  let start: number | null = null;
  let end: number | null = null;
  for (const node of contentTexts(message)) {
    if (node === range.startContainer) start = offset + range.startOffset;
    if (node === range.endContainer) {
      end = offset + range.endOffset;
      break;
    }
    offset += node.length;
  }
  return start !== null && end !== null && end > start ? { messageId, start, end } : null;
}

const compactText = (text: string) => text.replace(/\s+/g, "");

function resolveInMessage(message: Element, anchor: PassageAnchor, quote: string): Range | null {
  let offset = 0;
  let startNode: Text | null = null;
  let startOffset = 0;
  let endNode: Text | null = null;
  let endOffset = 0;
  let sliceText = "";
  for (const node of contentTexts(message)) {
    const next = offset + node.length;
    if (!startNode && next > anchor.start) {
      startNode = node;
      startOffset = anchor.start - offset;
    }
    if (startNode) {
      const from = node === startNode ? startOffset : 0;
      const to = next >= anchor.end ? anchor.end - offset : node.length;
      sliceText += node.data.slice(from, to);
    }
    if (next >= anchor.end) {
      endNode = node;
      endOffset = anchor.end - offset;
      break;
    }
    offset = next;
  }
  if (!startNode || !endNode) return null;
  if (compactText(sliceText) !== compactText(quote)) return null;
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  return range;
}

function resolveAnchor(root: HTMLElement, anchor: PassageAnchor, quote: string): Range | null {
  const exact: Element[] = [];
  const split: Element[] = [];
  const prefix = `${anchor.messageId}:before:`;
  for (const candidate of root.querySelectorAll(".ws-msg-assistant")) {
    const id = candidate.getAttribute("data-message-id");
    if (id === anchor.messageId) exact.push(candidate);
    else if (id?.startsWith(prefix)) split.push(candidate);
  }
  for (const message of [...exact, ...split]) {
    const range = resolveInMessage(message, anchor, quote);
    if (range) return range;
  }
  return null;
}

function selectedTexts(range: Range): Text[] {
  const top = range.commonAncestorContainer;
  if (top instanceof Text) return [top];
  const walker = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!range.intersectsNode(node)) continue;
    const parent = node.parentElement;
    if (parent?.closest(".ws-code-head, .passage-editor, .ws-tool-activity")) continue;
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
  const anchor = measureAnchor(message, range) ?? undefined;
  return { quote, range, held: range.toString(), anchor };
}

/** Lets the user answer selected passages of agent replies, and marks saved comments in place. */
export function PassageReplies({
  scroll,
  enabled,
  busy,
  writing,
  keep = false,
  replies = [],
  messages,
  jumpRequest,
  onAdd,
  onSideChat,
  onSelectReply,
  onResolvedChange,
}: {
  scroll: RefObject<HTMLElement | null>;
  enabled: boolean;
  busy: boolean;
  /** True while a reply is being written, so that new output does not scroll its passage away. */
  writing: RefObject<boolean>;
  /** Adds an unfinished reply to the draft when the chat leaves the screen. */
  keep?: boolean;
  replies?: readonly PassageReply[];
  /** Reference that changes whenever rendered messages update. */
  messages?: unknown;
  jumpRequest?: JumpRequest | null;
  onAdd: (reply: Pick<PassageReply, "quote" | "text" | "anchor">) => void;
  onSideChat?: (passage: { quote: string; messageId?: string }) => void;
  onSelectReply?: (id: string) => void;
  onResolvedChange?: (ids: ReadonlySet<string>) => void;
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
      if (keep && target && text) onAdd(toReplyPayload(target, text));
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

  return (
    <>
      <PassageMarkers
        scroll={scroll}
        replies={replies}
        messages={messages}
        editorOpen={open}
        jumpRequest={jumpRequest}
        onSelectReply={onSelectReply}
        onResolvedChange={onResolvedChange}
      />
      {open ? (
        <PassageEditor
          passage={target}
          scroll={scroll}
          busy={busy || !enabled}
          typed={typed}
          onClose={close}
          onAdd={(text) => {
            onAdd(toReplyPayload(target, text));
            close();
          }}
        />
      ) : (
        enabled &&
        selected && (
          <PassageTools
            passage={selected}
            scroll={scroll}
            onCopy={() => copyText((current() ?? selected).quote)}
            onSideChat={onSideChat ? () => {
              const passage = current() ?? selected;
              if (!passage) return setSelected(null);
              setSelected(null);
              getSelection()?.removeAllRanges();
              onSideChat({ quote: passage.quote, messageId: passage.anchor?.messageId });
            } : undefined}
            onReply={() => {
              const passage = current();
              if (!passage) return setSelected(null);
              setTarget(passage);
              getSelection()?.removeAllRanges();
            }}
          />
        )
      )}
    </>
  );
}

interface MarkerBadge {
  id: string;
  num: number;
  top: number;
  left: number;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function PassageMarkers({
  scroll,
  replies,
  messages,
  editorOpen,
  jumpRequest,
  onSelectReply,
  onResolvedChange,
}: {
  scroll: RefObject<HTMLElement | null>;
  replies: readonly PassageReply[];
  messages?: unknown;
  editorOpen: boolean;
  jumpRequest?: JumpRequest | null;
  onSelectReply?: (id: string) => void;
  onResolvedChange?: (ids: ReadonlySet<string>) => void;
}) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [badges, setBadges] = useState<MarkerBadge[]>([]);
  const [pulsedId, setPulsedId] = useState<string | null>(null);
  const rangesRef = useRef<Map<string, Range>>(new Map());
  const resolvedRef = useRef<ReadonlySet<string>>(new Set());
  const reportResolved = useCallback(
    (next: Set<string>) => {
      if (setsEqual(resolvedRef.current, next)) return;
      resolvedRef.current = next;
      onResolvedChange?.(next);
    },
    [onResolvedChange],
  );

  useLayoutEffect(() => {
    const view = scroll.current;
    const timeline = view?.querySelector<HTMLElement>(".ws-timeline") ?? null;
    setHost(timeline);
    const highlights = typeof Highlight === "function" ? CSS.highlights : null;
    if (!view || !timeline || !replies.length) {
      rangesRef.current.clear();
      highlights?.delete(SAVED_HIGHLIGHT);
      setBadges([]);
      reportResolved(new Set());
      return;
    }

    const compute = () => {
      const origin = timeline.getBoundingClientRect();
      const maxLeft = Math.max(0, origin.width - 22);
      const nextRanges = new Map<string, Range>();
      const nextBadges: MarkerBadge[] = [];
      const allRanges: Range[] = [];
      replies.forEach((item, index) => {
        if (!item.anchor) return;
        const range = resolveAnchor(timeline, item.anchor, item.quote);
        if (!range) return;
        const rects = typeof range.getClientRects === "function" ? range.getClientRects() : null;
        const rect = (rects && rects.length > 0 ? rects[rects.length - 1] : null) ?? range.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;
        nextRanges.set(item.id, range);
        allRanges.push(range);
        const top = rect.top - origin.top - 7;
        let left = Math.min(maxLeft, Math.max(0, rect.right - origin.left + 2));
        // Offset overlapping pills when two comments end at the same spot.
        while (nextBadges.some((b) => Math.abs(b.top - top) < 16 && Math.abs(b.left - left) < 20)) {
          left = Math.min(maxLeft, left + 20);
          if (left >= maxLeft) break;
        }
        nextBadges.push({ id: item.id, num: index + 1, top, left });
      });
      rangesRef.current = nextRanges;
      if (highlights) {
        if (allRanges.length) highlights.set(SAVED_HIGHLIGHT, new Highlight(...allRanges));
        else highlights.delete(SAVED_HIGHLIGHT);
      }
      setBadges(nextBadges);
      reportResolved(new Set(nextRanges.keys()));
    };

    compute();
    const observer = new ResizeObserver(compute);
    observer.observe(timeline);
    observer.observe(view);
    window.addEventListener("resize", compute);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", compute);
      highlights?.delete(SAVED_HIGHLIGHT);
    };
  }, [scroll, replies, messages, editorOpen, reportResolved]);

  useEffect(() => {
    if (!jumpRequest) return;
    const range = rangesRef.current.get(jumpRequest.id);
    if (!range) return;
    const el = range.startContainer.parentElement;
    el?.scrollIntoView({ block: "center", behavior: scrollBehavior() });
    const highlights = typeof Highlight === "function" ? CSS.highlights : null;
    highlights?.set(FOCUS_HIGHLIGHT, new Highlight(range));
    setPulsedId(jumpRequest.id);
    const timer = window.setTimeout(() => {
      highlights?.delete(FOCUS_HIGHLIGHT);
      setPulsedId((cur) => (cur === jumpRequest.id ? null : cur));
    }, FOCUS_MS);
    return () => {
      window.clearTimeout(timer);
      highlights?.delete(FOCUS_HIGHLIGHT);
    };
  }, [jumpRequest]);

  if (!host || !badges.length) return null;
  return createPortal(
    <div className="passage-markers-layer">
      {badges.map((badge) => (
        <button
          key={badge.id}
          type="button"
          className={`passage-marker${pulsedId === badge.id ? " pulse" : ""}`}
          data-reply-id={badge.id}
          aria-label={`Jump to draft comment ${badge.num}`}
          title={`Comment #${badge.num}`}
          style={{ top: `${badge.top}px`, left: `${badge.left}px` }}
          onClick={() => onSelectReply?.(badge.id)}
        >
          {badge.num}
        </button>
      ))}
    </div>,
    host,
  );
}

function PassageTools({ passage, scroll, onCopy, onReply, onSideChat }: {
  passage: Passage;
  scroll: RefObject<HTMLElement | null>;
  onCopy: () => void;
  onReply: () => void;
  onSideChat?: () => void;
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
      {onSideChat && (
        <button type="button" onClick={onSideChat}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="2" y="2.5" width="12" height="11" rx="2" />
            <line x1="10" y1="2.5" x2="10" y2="13.5" />
          </svg>
          Side chat
        </button>
      )}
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

/** The numbered pairs that go out with the next message. */
export function DraftReplies({
  replies,
  disabled,
  focusedId,
  resolvedIds,
  onChange,
  onRemove,
  onJump,
}: {
  replies: readonly PassageReply[];
  disabled: boolean;
  focusedId?: string | null;
  resolvedIds?: ReadonlySet<string>;
  onChange: (id: string, change: Pick<PassageReply, "text">) => void;
  onRemove: (id: string) => void;
  onJump?: (id: string) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const listRef = useRef<HTMLOListElement>(null);

  useEffect(() => {
    if (!focusedId || !listRef.current) return;
    for (const item of listRef.current.querySelectorAll<HTMLLIElement>("li[data-reply-id]")) {
      if (item.getAttribute("data-reply-id") === focusedId) {
        item.scrollIntoView({ block: "nearest", behavior: scrollBehavior() });
        break;
      }
    }
  }, [focusedId]);

  if (!replies.length) return null;
  return (
    <ol ref={listRef} className="passage-drafts" aria-label="Passage replies">
      {replies.map(({ id, quote, text, anchor, source }, index) => {
        const canJump = Boolean(anchor && (!resolvedIds || resolvedIds.has(id)));
        const isSide = source === "side";
        const isPr = source === "pr";
        const optionalNote = isSide || isPr;
        const badgeLabel = isPr ? "PR review" : isSide ? "Side answer" : null;
        return (
          <li key={id} data-reply-id={id} className={focusedId === id ? "passage-draft-flash" : undefined}>
            <button
              type="button"
              className="passage-num"
              aria-label={
                isPr
                  ? `Quoted PR item ${index + 1}`
                  : isSide
                    ? `Quoted side answer ${index + 1}`
                    : `Jump to passage ${index + 1}`
              }
              title={
                isPr
                  ? "Quoted from PR review"
                  : isSide
                    ? "Quoted from side chat"
                    : canJump
                      ? `Jump to passage ${index + 1}`
                      : "Passage not currently visible"
              }
              disabled={!canJump}
              onClick={() => onJump?.(id)}
            >
              {index + 1}
            </button>
            {editing === id ? (
              <div className="passage-fields">
                {badgeLabel && <span className="passage-side-badge">{badgeLabel}</span>}
                <blockquote>{quote}</blockquote>
                <textarea ref={focusAtEnd} aria-label={optionalNote ? "Optional note" : "Reply"} placeholder={optionalNote ? "Optional note…" : undefined} rows={2} value={text} readOnly={disabled}
                  onChange={(event) => onChange(id, { text: event.target.value })} />
              </div>
            ) : (
              <div>
                {badgeLabel && <span className="passage-side-badge">{badgeLabel}</span>}
                <blockquote>{quote}</blockquote>
                {text ? <p>{text}</p> : optionalNote ? <p className="passage-side-hint">Ready to send (optional note)</p> : null}
              </div>
            )}
            {isIncomplete({ id, quote, text, source }) && (
              <p className="passage-missing">Fill in your reply, or remove this comment.</p>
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
        );
      })}
    </ol>
  );
}
