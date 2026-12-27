import { useState } from "react";
import {
  BEHAVIOR_LABELS,
  sendShortcuts,
  type FollowUpAction,
  type FollowUpSettings,
  type QueuedFollowUp,
} from "../lib/follow-ups";
import { comboLabel } from "../shortcuts/shortcuts";

export interface QueueEdit {
  id: string;
  prompt: string;
}

export interface FollowUpQueueViewProps {
  queue: readonly QueuedFollowUp[];
  paused: boolean;
  /** A reply is under way, so the whole queue can steer it. */
  busy: boolean;
  editing: QueueEdit | null;
  /** A change is on its way to the daemon. */
  saving: boolean;
  onEditing: (next: QueueEdit | null) => void;
  onSave: () => void;
  onDelete: (id: string) => void;
  onResume: () => void;
}

export function FollowUpQueueView({
  queue,
  paused,
  busy,
  editing,
  saving,
  onEditing,
  onSave,
  onDelete,
  onResume,
}: FollowUpQueueViewProps) {
  return (
    <section className="ws-queue" aria-label="Queued follow-ups">
      <div className="ws-queue-head">
        <strong>Queued · {queue.length}</strong>
        {paused && <span className="ws-badge amber">Paused</span>}
        <button type="button" className="ws-btn" disabled={saving} onClick={onResume}>
          {busy ? "Steer all" : "Resume"}
        </button>
      </div>
      <ol className="ws-queue-list">
        {queue.map((item) => {
          const files = item.attachmentIds?.length ?? 0;
          if (editing?.id === item.id) {
            return (
              <li key={item.id} className="ws-queue-item editing">
                <textarea
                  className="ws-queue-edit"
                  aria-label="Queued message"
                  rows={2}
                  autoFocus
                  value={editing.prompt}
                  onChange={(e) => onEditing({ id: item.id, prompt: e.target.value })}
                />
                <button
                  type="button"
                  className="ws-btn primary"
                  disabled={saving || !editing.prompt.trim()}
                  onClick={onSave}
                >
                  Save
                </button>
                <button type="button" className="ws-btn" onClick={() => onEditing(null)}>
                  Cancel
                </button>
              </li>
            );
          }
          return (
            <li key={item.id} className="ws-queue-item">
              <span className="ws-queue-text">{item.prompt}</span>
              {files > 0 && (
                <span className="ws-queue-files">
                  {files} {files === 1 ? "file" : "files"}
                </span>
              )}
              <button
                type="button"
                className="ws-btn"
                disabled={saving}
                onClick={() => onEditing({ id: item.id, prompt: item.prompt })}
              >
                Edit
              </button>
              <button type="button" className="ws-btn" disabled={saving} onClick={() => onDelete(item.id)}>
                Delete
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function FollowUpQueue({
  queue,
  paused,
  busy,
  onAction,
}: {
  queue: readonly QueuedFollowUp[];
  paused: boolean;
  busy: boolean;
  /** Resolves to false when the daemon refused, so that an edit is not lost. */
  onAction: (action: FollowUpAction) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState<QueueEdit | null>(null);
  const [saving, setSaving] = useState(false);

  const run = async (action: FollowUpAction) => {
    setSaving(true);
    try {
      return await onAction(action);
    } finally {
      setSaving(false);
    }
  };

  return (
    <FollowUpQueueView
      queue={queue}
      paused={paused}
      busy={busy}
      editing={editing}
      saving={saving}
      onEditing={setEditing}
      onSave={() => {
        if (!editing) return;
        void run({ action: "edit", id: editing.id, prompt: editing.prompt.trim() }).then((saved) => {
          if (saved) setEditing(null);
        });
      }}
      onDelete={(id) => void run({ action: "delete", id })}
      onResume={() => void run({ action: "resume" })}
    />
  );
}

export function FollowUpSettingsPanel({
  settings,
  onChange,
}: {
  settings: FollowUpSettings;
  onChange: (next: FollowUpSettings) => void;
}) {
  const keys = sendShortcuts(settings.sendKey);
  const choice = <K extends keyof FollowUpSettings>(key: K, value: FollowUpSettings[K], label: string) => (
    <button
      type="button"
      className={`ws-btn${settings[key] === value ? " primary" : ""}`}
      aria-pressed={settings[key] === value}
      onClick={() => onChange({ ...settings, [key]: value })}
    >
      {label}
    </button>
  );
  return (
    <div className="ws-followup-settings" role="group" aria-label="Follow-up settings">
      <div className="ws-followup-row" role="group" aria-label="While the agent works">
        <span>While the agent works</span>
        {choice("behavior", "steer", BEHAVIOR_LABELS.steer)}
        {choice("behavior", "queue", BEHAVIOR_LABELS.queue)}
      </div>
      <div className="ws-followup-row" role="group" aria-label="Send with">
        <span>Send with</span>
        {choice("sendKey", "enter", comboLabel("Enter"))}
        {choice("sendKey", "modEnter", comboLabel("Mod+Enter"))}
      </div>
      <p>
        {keys.newline} adds a new line. These settings apply to all chats.
      </p>
    </div>
  );
}
