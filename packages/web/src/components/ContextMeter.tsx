import { useEffect, useId, useRef, useState } from "react";
import type { ContextUsage, UpdateChatSettingsRequest } from "@gomsoon/protocol";
import { useBackHandler } from "../lib/back-stack";
import { Panel } from "./ChatSettings";
import "./context-meter.css";

interface Props {
  usage: ContextUsage;
  limit?: number | null;
  model: string;
  busy: boolean;
  disabled: boolean;
  /** A ring that opens the details as a sheet, for the row under a phone's message box. */
  compact?: boolean;
  change: (request: UpdateChatSettingsRequest) => Promise<void>;
}

function tokens(n: number): string {
  if (n >= 1_000_000 && n % 100_000 === 0) return n / 1_000_000 + "M";
  return n < 1000 ? String(n) : Number((n / 1000).toFixed(1)) + "K";
}

const colors = ["#42cfaa", "#62a8fa", "#efa455", "#bc9af7", "#f3809b", "#86c974"];

/** Without a number it stays grey and cannot be pressed; the label says why. */
export function ContextRing({ percent, label, onClick }: { percent?: number; label: string; onClick?: () => void }) {
  return (
    <button type="button" className="context-ring" aria-haspopup={onClick && "dialog"} aria-label={label} title={label}
      disabled={!onClick} onClick={onClick}>
      <svg width="22" height="22" viewBox="0 0 22 22" fill="none" strokeWidth="3" aria-hidden="true">
        <circle cx="11" cy="11" r="8.5" stroke="#48484a" />
        {percent !== undefined && <circle cx="11" cy="11" r="8.5" pathLength="100"
          stroke={percent >= 85 ? "var(--gm-amber)" : "var(--gm-success)"}
          strokeDasharray={`${Math.min(percent, 100)} 100`} transform="rotate(-90 11 11)" />}
      </svg>
      {percent !== undefined && <span>{percent}%</span>}
    </button>
  );
}

export function ContextMeter({ usage, limit, model, busy, disabled, compact = false, change }: Props) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<string>();
  const confirming = confirmation === usage.id && !busy && !disabled && usage.compact;
  const [saving, setSaving] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    if (busy || disabled) setConfirmation(undefined);
  }, [busy, disabled]);
  const close = () => {
    if (!confirming) setOpen(false);
    setConfirmation(undefined);
    toggle.current?.focus({ preventScroll: true });
  };
  useBackHandler(open && !compact, close);

  const selected = limit ?? null;
  const pending = selected !== (usage.applied ?? null);
  const auto = usage.autoWindow ?? (usage.applied ? undefined : usage.window);
  const windowSize = (!busy && pending ? selected ?? auto : undefined) ?? usage.window;
  const { used, categories = [] } = usage;
  const percent = Math.round(used / windowSize * 100);
  const locked = disabled || saving;
  const save = async (value: number | "compact" | null) => {
    if (locked) return;
    setSaving(true);
    setConfirmation(undefined);
    try {
      await change({ contextChange: { id: usage.id, value } });
    } finally {
      setSaving(false);
    }
  };
  const unavailable = (n: number | null) => n !== null && n <= used && n !== selected;
  const split = categories.reduce((sum, part) => sum + part.tokens, 0);
  const showSplit = open && split > 0 && split <= used;
  const details = <>
        {(usage.choices.length > 0 || selected !== null) && <>
          <div className="context-line">
            <strong>Compaction window</strong>
            <span>{selected ? tokens(selected) : auto ? `Auto (${tokens(auto)})` : "Auto"}</span>
          </div>
          <div className="context-presets" role="group" aria-label="Compaction window">
            {[null, ...usage.choices].map(n => (
              <button type="button" key={n ?? "auto"} aria-pressed={n === selected}
                data-too-small={unavailable(n)} disabled={locked || confirming || unavailable(n)} onClick={() => n !== selected && void save(n)}>
                {n ? tokens(n) : "Auto"}
              </button>
            ))}
          </div>
          <p>Applies to this chat and new {model} chats in Gomsoon.</p>
          {!pending && usage.threshold && <p>Automatic compaction starts around {tokens(usage.threshold)} tokens.</p>}
          {pending && <p role="status">Takes effect on the next turn.</p>}
          {[null, ...usage.choices].some(unavailable) && <p>Choose a window larger than the current usage.</p>}
        </>}
        {categories.length > 0 && <div className="context-parts">
          {categories.map(({ name, tokens: amount }, i) => (
            <div className="context-part" key={i}>
              <i style={{ background: colors[i % colors.length] }} />
              <span>{name}</span><span>{tokens(amount)}</span>
              <span>{Number((amount / windowSize * 100).toFixed(1))}%</span>
            </div>
          ))}
        </div>}
        <footer>
          {confirming && <p>Summarize earlier messages now? Some details may be lost.</p>}
          <div className="context-line">
            {confirming ? <button type="button" autoFocus onClick={close}>Cancel</button>
              : <span>{tokens(Math.max(0, windowSize - used))} remaining</span>}
            {usage.compact && <button type="button" disabled={locked || busy}
              onClick={() => confirming ? void save("compact") : setConfirmation(usage.id)}>Compact now</button>}
          </div>
        </footer>
      </>;

  if (compact) {
    return (
      <>
        <ContextRing percent={percent} label={`Context ${percent}% used`} onClick={() => setOpen(true)} />
        <Panel open={open} className="ws-context-panel" title={`Context · ${percent}%`} showDone reserve={0}
          onClose={() => { setOpen(false); setConfirmation(undefined); }}>
          <div className="context-meter"><section className="context-details" aria-label="Context details">
            <div className="context-line"><span>Used</span><span>{tokens(used)} / {tokens(windowSize)}</span></div>
            {details}
          </section></div>
        </Panel>
      </>
    );
  }

  return (
    <div className="context-meter" onKeyDown={event => {
      if (event.key === "Escape" && open) {
        event.stopPropagation();
        close();
      }
    }}>
      <button type="button" ref={toggle} className="context-summary" aria-controls={id}
        aria-expanded={open} onClick={() => { setOpen(!open); setConfirmation(undefined); }}>
        <strong>Context · {percent}%</strong>
        <span className="context-track" aria-hidden="true">
          {showSplit && categories.map((part, i) => (
            <i key={i} style={{ background: colors[i % colors.length], width: part.tokens / windowSize * 100 + "%" }} />
          ))}
          <i style={{ width: (used - (showSplit ? split : 0)) / windowSize * 100 + "%",
            background: percent >= 85 ? "var(--gm-amber)" : "var(--gm-success)" }} />
        </span>
        <span title={used.toLocaleString() + " / " + windowSize.toLocaleString() + " tokens"}>
          {tokens(used)} / {tokens(windowSize)}
        </span>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d={open ? "M4 6l4 4 4-4" : "M4 10l4-4 4 4"} stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <section id={id} hidden={!open} aria-label="Context details" className="context-details">
        {details}
      </section>
    </div>
  );
}
