import { useEffect, useMemo, useRef, useState } from "react";
import type { ScreenRef } from "../plugins/app/surfaces";
import { BoltIcon, MessageIcon, SearchIcon, SectionIcon } from "../settings/icons";
import type { SettingsSearchItem } from "../settings/search";
import { usePlugins } from "../plugins/app/instance";
import { offered, pluginCommands, runCommand, shortcuts, useShortcutOverrides, APP_SHORTCUTS } from "../shortcuts/app";
import { comboLabel } from "../shortcuts/shortcuts";
import {
  buildCommandCenterSections,
  type CommandCenterItem,
  type CommandCenterSessionSummary,
} from "./search";

interface CommandCenterModalProps {
  open: boolean;
  sessions: readonly CommandCenterSessionSummary[];
  settingsItems: readonly SettingsSearchItem[];
  onClose: () => void;
  onSelectSession: (sessionId: string) => void;
  onSelectSetting: (item: SettingsSearchItem) => void;
  onRunAction: (actionId: "open-settings" | "import-sessions" | "refresh-providers") => void;
  /** The plugin screen that is open, whose own commands are offered. */
  pluginScreen?: ScreenRef | null;
}

function describeEntry(entry: CommandCenterItem): {
  title: string;
  subtitle: string;
  badge: string | null;
} {
  switch (entry.kind) {
    case "command":
      return { title: entry.title, subtitle: entry.subtitle, badge: entry.shortcut };
    case "action":
      return { title: entry.title, subtitle: entry.subtitle, badge: null };
    case "session":
      return {
        title: entry.session.title,
        subtitle: `${entry.session.workspaceName} · ${entry.session.provider}`,
        badge: "Session",
      };
    case "setting":
      return {
        title: entry.item.title,
        subtitle: entry.item.sectionLabel ?? "Settings section",
        badge: null,
      };
  }
}

export function CommandCenterModal({
  open,
  sessions,
  settingsItems,
  onClose,
  onSelectSession,
  onSelectSetting,
  onRunAction,
  pluginScreen = null,
}: CommandCenterModalProps) {
  const { loaded } = usePlugins();
  const overrides = useShortcutOverrides();
  const commands = useMemo(() => {
    const all = pluginCommands(loaded);
    const rows = shortcuts.rows([...APP_SHORTCUTS, ...all]);
    return offered(all, pluginScreen).map((entry) => {
      const row = rows.find((candidate) => candidate.id === entry.id)!;
      const lost = row.shadowedBy;
      return {
        kind: "command" as const,
        id: entry.id,
        title: entry.title,
        subtitle: lost ? `${entry.group} · ${comboLabel(row.current)} is used by ${lost}` : entry.group,
        shortcut: lost || !row.current ? null : comboLabel(row.current),
        run: () => runCommand(entry),
      };
    });
    // `overrides` changes what `rows` says.
  }, [loaded, overrides, pluginScreen]);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const sections = useMemo(
    () => buildCommandCenterSections({ query, sessions, settingsItems, commands }),
    [query, sessions, settingsItems, commands],
  );

  const flatItems = useMemo(
    () => sections.flatMap((section) => section.items),
    [sections],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      setQuery("");
      setActiveIndex(0);
      if (!dialog.open) {
        dialog.showModal();
      }
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    if (activeIndex >= flatItems.length) {
      setActiveIndex(0);
    }
  }, [activeIndex, flatItems.length]);

  const executeItem = (entry: CommandCenterItem) => {
    onClose();
    if (entry.kind === "command") {
      entry.run();
    } else if (entry.kind === "action") {
      onRunAction(entry.actionId);
    } else if (entry.kind === "session") {
      onSelectSession(entry.session.id);
    } else {
      onSelectSetting(entry.item);
    }
  };

  const activeEntry = flatItems[activeIndex];
  const activeOptionId = activeEntry ? `gm-cmdk-opt-${activeIndex}` : undefined;
  let runningIndex = 0;

  return (
    <dialog
      ref={dialogRef}
      className="gm-cmdk-dialog"
      aria-label="Command Center"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          onClose();
        }
      }}
    >
      <div className="gm-cmdk-card">
        <div className="gm-cmdk-input-bar">
          <SearchIcon size={16} />
          <input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={open && flatItems.length > 0}
            aria-controls="gm-cmdk-listbox"
            aria-activedescendant={activeOptionId}
            className="gm-cmdk-input"
            aria-label="Search sessions, actions, and settings"
            placeholder="Search sessions, actions, or settings…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                if (flatItems.length > 0) {
                  setActiveIndex((prev) => (prev + 1) % flatItems.length);
                }
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                if (flatItems.length > 0) {
                  setActiveIndex((prev) => (prev - 1 + flatItems.length) % flatItems.length);
                }
              } else if (e.key === "Enter") {
                e.preventDefault();
                const picked = flatItems[activeIndex];
                if (picked) executeItem(picked);
              } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="gm-cmdk-clear"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
            >
              ×
            </button>
          )}
          <span className="gm-kbd">Esc</span>
        </div>

        <div
          id="gm-cmdk-listbox"
          className="gm-cmdk-list"
          role="listbox"
          aria-label="Command Center results"
        >
          {sections.length === 0 ? (
            <div className="gm-rail-empty" style={{ textAlign: "center", padding: "24px 12px" }}>
              No sessions, actions, or settings match &ldquo;{query.trim()}&rdquo;.
            </div>
          ) : (
            sections.map((section, sectionIdx) => (
              <div
                key={section.id}
                className={sectionIdx > 0 ? "gm-cmdk-section-divider" : undefined}
              >
                <div className="gm-cmdk-section-head">
                  <span>{section.title}</span>
                  <span className="gm-tabular">
                    {section.totalCount > section.items.length
                      ? `${section.items.length}/${section.totalCount}`
                      : section.totalCount}
                  </span>
                </div>
                {section.items.map((entry) => {
                  const idx = runningIndex++;
                  const isActive = idx === activeIndex;
                  const meta = describeEntry(entry);
                  return (
                    <button
                      key={entry.id}
                      id={`gm-cmdk-opt-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={`gm-cmdk-item${isActive ? " active" : ""}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => executeItem(entry)}
                    >
                      <span className="gm-cmdk-item-left">
                        {(entry.kind === "action" || entry.kind === "command") && <BoltIcon size={15} />}
                        {entry.kind === "session" && <MessageIcon size={15} />}
                        {entry.kind === "setting" && (
                          <SectionIcon id={entry.item.section} size={15} />
                        )}
                        <span className="gm-cmdk-item-text">
                          <span className="gm-cmdk-item-title">{meta.title}</span>
                          <span className="gm-cmdk-item-sub">{meta.subtitle}</span>
                        </span>
                      </span>
                      {meta.badge && <span className="gm-pill">{meta.badge}</span>}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="gm-cmdk-footer">
          <div className="gm-cmdk-hints">
            <span>
              <span className="gm-kbd">↑</span> <span className="gm-kbd">↓</span> navigate
            </span>
            <span>
              <span className="gm-kbd">↵</span> open
            </span>
          </div>
          <span className="gm-tabular">
            {flatItems.length} {flatItems.length === 1 ? "result" : "results"}
          </span>
        </div>
      </div>
    </dialog>
  );
}
