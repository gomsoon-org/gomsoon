/** Settings → Keyboard shortcuts: what each action's keys are, and changing them. */
import { useEffect, useState } from "react";
import { usePlugins } from "../plugins/app/instance";
import { APP_SHORTCUTS, pluginCommands, shortcuts, useShortcutOverrides } from "./app";
import { capturedCombo, comboLabel, type ShortcutRow } from "./shortcuts";
import "./shortcuts.css";

/** A button that goes away when pressed leaves the focus with the one that stays in its row. */
const focusChange = (pressed: HTMLElement) => pressed.parentElement?.querySelector("button")?.focus();

export function ShortcutRows(props: {
  rows: readonly ShortcutRow[];
  recording: string | null;
  refused: string | null;
  onRecord: (id: string | null) => void;
  onSet: (id: string, combo: string | null) => void;
}) {
  const groups = [...new Set(props.rows.map((row) => row.group))];
  return (
    <>
      {groups.map((group) => (
        <section key={group} className="kb-group" aria-label={group}>
          <h2 className="gm-section-label">{group}</h2>
          {props.rows
            .filter((row) => row.group === group)
            .map((row) => {
              const recording = props.recording === row.id;
              return (
                <div key={row.id} className="kb-row" data-shortcut={row.id}>
                  <div className="kb-what">
                    <div className="gm-setting-label">{row.title}</div>
                    {row.shadowedBy ? (
                      <div className="kb-warn">
                        {comboLabel(row.current)} goes to “{row.shadowedBy}” instead
                      </div>
                    ) : (
                      row.others.length > 0 && <div className="gm-setting-desc">Also used by {row.others.join(", ")}</div>
                    )}
                    {recording && props.refused && (
                      <div className="kb-warn" role="alert">
                        {props.refused}
                      </div>
                    )}
                  </div>
                  <kbd className={`kb-keys${row.current ? "" : " none"}`}>
                    {recording ? "Press the keys… Esc cancels" : row.current ? comboLabel(row.current) : "No shortcut"}
                  </kbd>
                  <div className="kb-actions">
                    <button
                      type="button"
                      className="ws-btn"
                      aria-label={`${recording ? "Cancel changing" : "Change"} the shortcut of ${row.title}`}
                      onClick={() => props.onRecord(recording ? null : row.id)}
                    >
                      {recording ? "Cancel" : "Change"}
                    </button>
                    {row.current && (
                      <button
                        type="button"
                        className="ws-btn"
                        aria-label={`Remove the shortcut of ${row.title}`}
                        onClick={(event) => {
                          focusChange(event.currentTarget);
                          props.onSet(row.id, "");
                        }}
                      >
                        Remove
                      </button>
                    )}
                    {row.changed && (
                      <button
                        type="button"
                        className="ws-btn"
                        aria-label={`Restore the default shortcut of ${row.title}`}
                        onClick={(event) => {
                          focusChange(event.currentTarget);
                          props.onSet(row.id, null);
                        }}
                      >
                        Reset
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
        </section>
      ))}
    </>
  );
}

export function ShortcutsSettings() {
  const { loaded } = usePlugins();
  useShortcutOverrides();
  const [recording, setRecording] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);

  useEffect(() => {
    if (!recording) return;
    // Heard before the app's own shortcuts, which must not run while keys are being set.
    const onKeyDown = (event: KeyboardEvent) => {
      // Tab still moves the focus, so the keyboard is never held here.
      if (event.key === "Tab") return;
      // And a plain Enter or Space still presses the button it is on, such as Cancel.
      const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
      if (plain && (event.key === "Enter" || event.key === " ") && event.target instanceof HTMLButtonElement) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecording(null);
        return;
      }
      const captured = capturedCombo(event);
      if (!captured) return;
      if ("refused" in captured) {
        setRefused(captured.refused);
        return;
      }
      shortcuts.set(recording, captured.combo);
      setRecording(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recording]);

  const rows = shortcuts.rows([...APP_SHORTCUTS, ...pluginCommands(loaded)]);
  const recorded = rows.find((row) => row.id === recording);

  return (
    <div className="gm-setting-stack" data-control-id="ctrl-shortcuts-list" tabIndex={-1}>
      <p className="gm-sr-only" role="status">
        {recorded ? `Press the new keys for ${recorded.title}, or Escape to cancel.` : ""}
      </p>
      <ShortcutRows
        rows={rows}
        recording={recording}
        refused={refused}
        onRecord={(id) => {
          setRefused(null);
          setRecording(id);
        }}
        onSet={(id, combo) => {
          setRecording(null);
          shortcuts.set(id, combo);
        }}
      />
    </div>
  );
}
