import { inPeriod, parseQuery, textRank, type ChatMessage } from "@gomsoon/protocol";
import { frontKey } from "../older-messages";

/** What a mounted chat offers to a search in it. */
export interface TranscriptSource {
  sessionId: string;
  messages: readonly ChatMessage[];
  hasOlderMessages: boolean;
  loading: boolean;
  /** Where the find bar is drawn. */
  surface: HTMLElement | null;
  loadOlder: () => Promise<void>;
  /** Marks a message, and scrolls to it when asked. Returns what removes the mark. */
  reveal: (messageId: string, query: string, scroll: boolean) => () => void;
}

export function createTranscriptRegistry() {
  const shown = new Map<string, TranscriptSource>();
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((listener) => listener());
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: (sessionId: string) => shown.get(sessionId),
    publish(source: TranscriptSource) {
      shown.set(source.sessionId, source);
      changed();
    },
    /** `reveal` names the view that leaves, so that it does not take a newer one with it. */
    remove(sessionId: string, reveal: TranscriptSource["reveal"]) {
      if (shown.get(sessionId)?.reveal !== reveal) return;
      shown.delete(sessionId);
      changed();
    },
  };
}

export const transcripts = createTranscriptRegistry();

/** The messages that match, oldest first. `targetId` is the one a search result points at. */
export function findMatches(messages: readonly ChatMessage[], query: string, targetId?: string | null): string[] {
  const q = parseQuery(query);
  const searching = q.terms.length + q.phrases.length > 0;
  // The filters about a whole chat do not apply inside one.
  const from = q.filters.from === "me" ? "user" : q.filters.from === "ai" ? "assistant" : q.filters.from;
  const matches = (m: ChatMessage) =>
    searching && (!from || m.role === from) && inPeriod(q, m.timestamp) && textRank(m.text, q) > 0;
  return messages.filter((m) => m.id === targetId || matches(m)).map((m) => m.id);
}

/** `complete` says that no older message is still to come. */
export function currentMatch(
  matches: readonly string[],
  chosen: string | null,
  targetId: string | null,
  complete: boolean,
): string | null {
  if (chosen && matches.includes(chosen)) return chosen;
  if (chosen && chosen === targetId && !complete) return null;
  return matches.at(-1) ?? null;
}

/** 1 is the next newer match, -1 the next older one. */
export function stepMatch(matches: readonly string[], current: string | null, delta: 1 | -1): string | null {
  const at = current ? matches.indexOf(current) : -1;
  if (at === -1) return matches.at(-1) ?? null;
  return matches[(at + delta + matches.length) % matches.length] ?? null;
}

/** The front of the chat before which to load now, or null. Each front is asked for once. */
export function olderToLoad(source: TranscriptSource, wanted: boolean, askedFront: string | null): string | null {
  if (!wanted || !source.hasOlderMessages || source.loading) return null;
  const front = frontKey(source.messages);
  return front === askedFront ? null : front;
}

/** Tool input and output are not searched, so they are not marked either. */
const TEXT_BLOCKS = ".ws-markdown, .ws-user-text, .pl-note";
const HIGHLIGHT = "gm-find";

/** One query can run over several text nodes, as over the end of a bold word. */
function rangesIn(block: Element, needle: string): Range[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  const text = nodes.map((node) => node.data).join("");
  const lower = text.toLowerCase();
  // A few letters grow in lower case, which would shift every position after them.
  if (lower.length !== text.length) return [];
  const point = (offset: number): [Text, number] => {
    let rest = offset;
    for (const node of nodes) {
      if (rest < node.length) return [node, rest];
      rest -= node.length;
    }
    const last = nodes.at(-1)!;
    return [last, last.length];
  };
  const ranges: Range[] = [];
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + needle.length)) {
    const range = document.createRange();
    range.setStart(...point(at));
    const [end, offset] = point(at + needle.length - 1);
    range.setEnd(end, offset + 1);
    ranges.push(range);
  }
  return ranges;
}

export function revealMessage(root: HTMLElement, messageId: string, query: string, scroll: boolean): () => void {
  const message = [...root.querySelectorAll<HTMLElement>("[data-message-id]")].find(
    (node) => node.dataset.messageId === messageId,
  );
  if (!message) return () => undefined;
  message.classList.add("gm-find-current");

  const { terms, phrases } = parseQuery(query);
  const blocks: Element[] = message.matches(TEXT_BLOCKS) ? [message] : [...message.querySelectorAll(TEXT_BLOCKS)];
  const ranges = blocks.flatMap((block) => [...phrases, ...terms].flatMap((needle) => rangesIn(block, needle)));
  // Without the Highlight API the message is still outlined.
  const highlights = typeof Highlight === "function" ? CSS.highlights : null;
  if (ranges.length) highlights?.set(HIGHLIGHT, new Highlight(...ranges));

  if (scroll) {
    const first = ranges[0];
    let folded = first?.startContainer.parentElement?.closest("details");
    for (; folded; folded = folded.parentElement?.closest("details")) folded.open = true;
    const box = (first ?? message).getBoundingClientRect();
    const room = Math.max(0, root.clientHeight - box.height) / 2;
    root.scrollTop += box.top - root.getBoundingClientRect().top - room;
  }

  return () => {
    message.classList.remove("gm-find-current");
    highlights?.delete(HIGHLIGHT);
  };
}
