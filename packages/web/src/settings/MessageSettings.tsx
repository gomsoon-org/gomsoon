import { useEffect, useState } from "react";
import { getFollowUpSettings, updateFollowUpSettings } from "../api";
import { BEHAVIOR_LABELS, sendShortcuts, type FollowUpSettings } from "../lib/follow-ups";
import { comboLabel } from "../shortcuts/shortcuts";

export function MessageSettings() {
  const [settings, setSettings] = useState<FollowUpSettings | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (saving) return;
    let revision = 0;
    const refresh = async () => {
      const request = ++revision;
      try {
        const current = await getFollowUpSettings();
        if (request === revision) {
          setSettings(current);
          setError("");
        }
      } catch {
        if (request === revision) setError("Could not load message settings.");
      }
    };
    if (!settings) void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      revision++;
      window.removeEventListener("focus", refresh);
    };
  }, [attempt, saving, settings]);

  if (!settings) {
    if (!error) return <div role="status">Loading message settings…</div>;
    return (
      <div className="gm-banner error" role="alert">
        {error}
        <button type="button" className="gm-ghost-btn" onClick={() => {
          setError("");
          setAttempt(n => n + 1);
        }}>Retry</button>
      </div>
    );
  }

  async function save(change: Partial<FollowUpSettings>) {
    setSaving(true);
    setError("");
    try {
      setSettings(await updateFollowUpSettings(change));
    } catch {
      setError("Could not save message settings. Try again.");
    } finally {
      setSaving(false);
    }
  }

  const keys = sendShortcuts(settings.sendKey);
  const choice = <K extends keyof FollowUpSettings>(key: K, value: FollowUpSettings[K], label: string) => (
    <button
      type="button"
      className={`ws-btn${settings[key] === value ? " primary" : ""}`}
      aria-pressed={settings[key] === value}
      disabled={saving}
      onClick={() => void save({ [key]: value })}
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
      {error && <div role="alert">{error}</div>}
      <p>
        {keys.newline} adds a new line. These settings apply to all chats.
      </p>
    </div>
  );
}
