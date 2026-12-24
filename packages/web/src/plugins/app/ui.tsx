/** The parts given to plugins. They use the app's own classes, so they follow its look. */
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Ui } from "@gomsoon/plugin-sdk/app";
import { MarkdownContent } from "../../components/MarkdownContent.js";
import { ToggleSwitch } from "../../settings/ToggleSwitch.js";
import { usePluginHandler } from "./Surface.js";
import "./app.css";

export const ui: Ui = {
  Stack({ children, row, gap = 8, wrap, grow, scroll, style }) {
    const layout: CSSProperties = {
      flexDirection: row ? "row" : "column",
      alignItems: row ? "center" : "stretch",
      flexWrap: wrap ? "wrap" : "nowrap",
      gap,
      ...(grow ? { flex: 1 } : {}),
      ...(scroll ? { overflow: "auto" } : {}),
      ...style,
    };
    return (
      <div className={`pl-stack ${row ? "row" : "column"}`} style={layout}>
        {children}
      </div>
    );
  },

  Heading: ({ children }) => <h2 className="pl-heading">{children}</h2>,

  Text: ({ children, muted, small }) => (
    <p className={`pl-text${muted ? " muted" : ""}${small ? " small" : ""}`}>{children}</p>
  ),

  Card: ({ children, label }) => (
    <section className="pl-card" aria-label={label}>
      {children}
    </section>
  ),

  Button: function PluginButton({ children, onPress, variant = "default", disabled }) {
    const run = usePluginHandler();
    // Held while it works, so that a second press does not do it twice. Not `disabled`, which
    // would drop the keyboard's focus.
    const held = useRef(false);
    const [busy, setBusy] = useState(false);
    return (
      <button
        type="button"
        className={`ws-btn pl-btn${variant === "default" ? "" : ` ${variant}`}`}
        aria-disabled={disabled || busy || undefined}
        onClick={() => {
          if (disabled || held.current) return;
          held.current = true;
          setBusy(true);
          void run(onPress).finally(() => {
            held.current = false;
            setBusy(false);
          });
        }}
      >
        {children}
      </button>
    );
  },

  TextField: function PluginTextField({ label, value, onChange, onSubmit, placeholder, hideLabel, autoFocus }) {
    const run = usePluginHandler();
    const id = useId();
    // As with a button, Enter does not send again while the last send is at work.
    const sending = useRef(false);
    return (
      <div className="pl-field">
        <label htmlFor={id} className={hideLabel ? "pl-hidden" : "pl-label"}>
          {label}
        </label>
        <input
          id={id}
          className="gm-input"
          value={value}
          placeholder={placeholder}
          autoFocus={autoFocus}
          onChange={(event) => {
            const next = event.target.value;
            void run(() => onChange(next));
          }}
          onKeyDown={(event) => {
            // The Enter that ends an input method's composing is not a send.
            if (!onSubmit || event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (event.repeat || sending.current) return;
            sending.current = true;
            const typed = event.currentTarget.value;
            void run(() => onSubmit(typed)).finally(() => (sending.current = false));
          }}
        />
      </div>
    );
  },

  Toggle: function PluginToggle({ label, detail, checked, onChange }) {
    const run = usePluginHandler();
    return (
      <div className="pl-toggle">
        <span>
          <span className="pl-toggle-label">{label}</span>
          {detail && <span className="pl-text muted small">{detail}</span>}
        </span>
        <ToggleSwitch label={label} checked={checked} onChange={(next) => void run(() => onChange(next))} />
      </div>
    );
  },

  Select: function PluginSelect({ label, value, options, onChange, hideLabel }) {
    const run = usePluginHandler();
    const id = useId();
    return (
      <div className="pl-field">
        <label htmlFor={id} className={hideLabel ? "pl-hidden" : "pl-label"}>
          {label}
        </label>
        <select
          id={id}
          className="gm-input pl-select"
          value={value}
          onChange={(event) => {
            const next = event.target.value;
            void run(() => onChange(next));
          }}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
    );
  },

  Chips: function PluginChips({ label, value, options, onChange }) {
    const run = usePluginHandler();
    return (
      <div className="pl-chips" role="group" aria-label={label}>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            className="pl-chip"
            aria-pressed={option.value === value}
            onClick={() => void run(() => onChange(option.value))}
          >
            {option.label}
          </button>
        ))}
      </div>
    );
  },

  List: function PluginList({ label, items, selected, onSelect }) {
    const run = usePluginHandler();
    return (
      <ul className="pl-list" aria-label={label}>
        {items.map((item) => (
          <li key={item.id}>
            <button
              type="button"
              className="pl-item"
              aria-current={item.id === selected ? "true" : undefined}
              onClick={() => void run(() => onSelect(item.id))}
            >
              <span>{item.title}</span>
              {item.detail && <span className="pl-text muted small">{item.detail}</span>}
            </button>
          </li>
        ))}
      </ul>
    );
  },

  ListDetail: function PluginListDetail({ list, detail, onBack }) {
    const run = usePluginHandler();
    const open = detail !== null && detail !== undefined && detail !== false;
    const listPane = useRef<HTMLDivElement>(null);
    const back = useRef<HTMLButtonElement>(null);
    const opener = useRef<HTMLElement | null>(null);
    const wasOpen = useRef(open);
    // A narrow screen shows one side at a time, so the focus has to go along.
    useEffect(() => {
      if (wasOpen.current === open) return;
      wasOpen.current = open;
      const focused = document.activeElement;
      const lost = !focused || focused === document.body;
      if (!open) {
        if (lost) opener.current?.focus();
      } else if (listPane.current?.getClientRects().length === 0 && (lost || listPane.current.contains(focused))) {
        back.current?.focus();
      }
    }, [open]);
    return (
      <div className={`pl-split${open ? " open" : ""}`}>
        <div
          ref={listPane}
          className="pl-split-list"
          onClickCapture={(event) => (opener.current = (event.target as Element).closest("button"))}
        >
          {list}
        </div>
        <div className="pl-split-detail">
          {open && (
            <button ref={back} type="button" className="ws-btn pl-back" onClick={() => void run(onBack)}>
              ← Back
            </button>
          )}
          {detail as ReactNode}
        </div>
      </div>
    );
  },

  Markdown: ({ text }) => (
    <div className="pl-markdown">
      <MarkdownContent text={text} />
    </div>
  ),

  Notice: ({ title, children, error }) => (
    <div className={`pl-notice${error ? " error" : ""}`} role={error ? "alert" : "status"}>
      <p className="pl-notice-title">{title}</p>
      {children}
    </div>
  ),
};
