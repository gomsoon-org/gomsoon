import { composerKey, type SendKey } from "../lib/follow-ups";
import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { ChatSessionProvider, PromptSuggestion } from "@gomsoon/protocol";
import { isNativeMobileRuntime, promptSuggestions, type SuggestionTarget } from "../api";
import { normalizeSheet } from "../lib/sheet-draft";
import { activeToken, chooseItem, draftText, editDraft, type PromptDraft } from "./prompt-choices";

const SIZES_ITSELF = typeof CSS !== "undefined" && !!CSS.supports?.("field-sizing", "content");

interface Props {
  sessionId: string;
  suggestionTarget?: SuggestionTarget;
  /** False where the files and skills are on another person's computer. */
  suggests?: boolean;
  readOnly?: boolean;
  wsConnected?: boolean;
  provider: ChatSessionProvider;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  draft: PromptDraft;
  onChange: (draft: PromptDraft) => void;
  onFiles: (files: File[]) => void;
  sendKey: SendKey;
  onSubmit: (opposite: boolean) => void;
  placeholder: string;
  shortcutHint: string;
}

export function suggestionCacheKey(
  target: SuggestionTarget,
  provider: ChatSessionProvider,
  kind: "slash" | "file" | undefined,
  search: string,
): string {
  const targetKey = typeof target === "string" ? target : `ws:${target.workspaceId ?? "recents"}`;
  return JSON.stringify([targetKey, provider, kind, search]);
}

export function PromptInput({ sessionId, suggestionTarget, suggests = true, readOnly = false, wsConnected = true, provider, textareaRef, draft, onChange, onFiles, sendKey, onSubmit, placeholder, shortcutHint }: Props) {
  const mobile = isNativeMobileRuntime() ||
    (typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches);
  const text = draftText(draft);
  const [caret, setCaret] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const [result, setResult] = useState<{ key: string; items: PromptSuggestion[]; error?: boolean }>();
  const restore = useRef<number | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const token = caret === null || !suggests ? null : activeToken(text, caret);
  const kind = token?.kind;
  const query = token?.query.toLowerCase() ?? "";
  const search = kind === "file" ? query : "";
  const target = suggestionTarget ?? sessionId;
  const key = suggestionCacheKey(target, provider, kind, search);
  const loaded = result?.key === key ? result : undefined;
  const items = (loaded?.items ?? [])
    .filter(item => item.name.toLowerCase().includes(query))
    .sort((a, b) => Number(b.name.toLowerCase().startsWith(query)) - Number(a.name.toLowerCase().startsWith(query)))
    .slice(0, 50);
  const selected = index < items.length ? index : 0;

  useEffect(() => {
    if (!kind) {
      setResult(prev => (prev?.error ? undefined : prev));
      return;
    }
    if (!wsConnected) return;
    let ignore = false;
    setResult(prev => (prev?.key === key && prev.error ? undefined : prev));
    const timer = setTimeout(() => {
      promptSuggestions(target, provider, kind, search).then(
        items => { if (!ignore) setResult({ key, items }); },
        () => { if (!ignore) setResult({ key, items: [], error: true }); },
      );
    }, kind === "file" ? 130 : 0);
    return () => { ignore = true; clearTimeout(timer); };
  }, [key, provider, kind, search, wsConnected]);

  // React also writes the text into the element's children with every key, and then the browser works
  // out the styles of the whole app again. Nothing reads that copy, so it is not written.
  useLayoutEffect(() => {
    const el = textareaRef.current!;
    Object.defineProperty(el, "defaultValue", { configurable: true, get: () => el.value, set: () => undefined });
  }, [textareaRef]);

  useLayoutEffect(() => {
    const el = textareaRef.current!;
    const resize = () => {
      // Measuring lays out the whole chat again, so text is left to the browser where it can.
      if (SIZES_ITSELF && el.value) return;
      if (SIZES_ITSELF) el.style.setProperty("field-sizing", "fixed");
      else el.style.height = "auto";
      if (!el.value) {
        el.placeholder = `${placeholder} (${shortcutHint})`;
        if (el.scrollHeight > el.clientHeight) el.placeholder = placeholder;
      }
      if (SIZES_ITSELF) el.style.removeProperty("field-sizing");
      else el.style.height = el.scrollHeight + "px";
    };
    resize();
    if (restore.current !== null) {
      el.focus();
      el.setSelectionRange(restore.current, restore.current);
      restore.current = null;
    }
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === el.clientWidth) return;
      width = el.clientWidth;
      resize();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [draft, textareaRef, placeholder, shortcutHint]);

  useLayoutEffect(() => {
    menu.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected, loaded]);

  function pick(item: PromptSuggestion) {
    if (!token) return;
    const next = chooseItem(draft, token.end, item);
    restore.current = next.caret;
    setCaret(null);
    setIndex(0);
    onChange(next.draft);
  }

  return <>
    {token && <div className="prompt-results" ref={menu} id={id} role="listbox" aria-label={kind === "file" ? "Files" : "Commands and skills"}>
      {!items.length && <div role="status">{!loaded ? "Searching…" : loaded.error ? "Cannot load suggestions." : "No matches"}</div>}
      {items.map((item, i) => <button type="button" key={item.name} role="option" id={id + i}
        aria-selected={i === selected} tabIndex={-1}
        onMouseDown={event => event.preventDefault()} onClick={() => pick(item)}>
        <span>{kind === "file" ? "@" : "/"}</span>
        <span>{item.name}{item.description && <small>{item.description}</small>}</span>
        <small>{item.kind}</small>
      </button>)}
    </div>}
    <textarea ref={textareaRef} className="ws-textarea" aria-label="Prompt input"
      aria-autocomplete={suggests ? "list" : undefined} aria-controls={token ? id : undefined}
      aria-activedescendant={token && items.length ? id + selected : undefined}
      readOnly={readOnly} rows={1} value={text} placeholder={placeholder} title={mobile ? undefined : shortcutHint}
      onChange={e => {
        setCaret(e.target.selectionStart);
        setIndex(0);
        onChange(editDraft(draft, e.target.value, e.target.selectionStart));
      }}
      onClick={e => setCaret(e.currentTarget.selectionStart)}
      onBlur={event => {
        if (!menu.current?.contains(event.relatedTarget)) {
          setCaret(null);
          const normalized = normalizeSheet(draft);
          if (normalized !== draft) onChange(normalized);
        }
      }}
      onPaste={e => {
        const files = Array.from(e.clipboardData.files);
        if (!files.length) return;
        if (!e.clipboardData.types.includes("text/plain")) e.preventDefault();
        onFiles(files);
      }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (token && e.key === "Escape") { e.preventDefault(); setCaret(null); return; }
        if (token && items.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
          e.preventDefault();
          setIndex((selected + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
          return;
        }
        if (token && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && ((e.key === "Enter" && !mobile) || e.key === "Tab") && (items.length || !loaded)) {
          e.preventDefault();
          if (items[selected]) pick(items[selected]);
          return;
        }
        const action = composerKey(e.nativeEvent, sendKey, mobile);
        if (action === "newline" && (e.altKey || e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          const box = e.currentTarget;
          box.setRangeText("\n", box.selectionStart, box.selectionEnd, "end");
          setCaret(null);
          onChange(editDraft(draft, box.value, box.selectionStart));
        } else if (action === "default" || action === "opposite") {
          e.preventDefault();
          // A held key that did something else first, such as adding a passage reply, must not send.
          if (!e.repeat) onSubmit(action === "opposite");
        }
        if (["ArrowLeft", "ArrowRight", "Home", "End", "ArrowUp", "ArrowDown"].includes(e.key)) setCaret(null);
      }} />
  </>;
}
