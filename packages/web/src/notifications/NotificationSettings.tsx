/** The settings page for what this Mac notifies about. A switch applies as soon as it is flipped. */
import { useEffect, useState } from "react";
import type { NotificationPreferences, RedactedDaemonConfig } from "@gomsoon/protocol";
import { fetchDaemonConfig, patchDaemonConfig, sendTestNotification } from "../api";
import { ToggleSwitch } from "../settings/ToggleSwitch";

type Row = {
  key: keyof NotificationPreferences;
  control: string;
  label: string;
  description: string;
};

const MAIN: Row = {
  key: "enabled",
  control: "ctrl-notifications-all",
  label: "Notifications on this Mac",
  description: "Turning this off silences everything below.",
};

const EVENTS: Row[] = [
  {
    key: "finished",
    control: "ctrl-notifications-finished",
    label: "Finished",
    description: "An agent you started completes its work.",
  },
  {
    key: "failed",
    control: "ctrl-notifications-failed",
    label: "Failed",
    description: "An agent or a scheduled run stops with an error.",
  },
  {
    key: "permission",
    control: "ctrl-notifications-permission",
    label: "Waiting for permission",
    description: "An agent cannot go on until you allow something.",
  },
];

const AGENT_MESSAGES: Row = {
  key: "agentMessages",
  control: "ctrl-notifications-agent",
  label: "Agent messages",
  description: "Titles and text that an agent sends with notify_user.",
};

const PLUGIN_MESSAGES: Row = {
  key: "pluginMessages",
  control: "ctrl-notifications-plugin",
  label: "Plugin messages",
  description: "Titles and text that a plugin sends.",
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function NotificationSettings({
  rowClass,
  onConfigSynced,
}: {
  rowClass: (controlId: string) => string;
  onConfigSynced: (config: RedactedDaemonConfig) => void;
}) {
  const [preferences, setPreferences] = useState<NotificationPreferences | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchDaemonConfig().then(
      (config) => setPreferences(config.notifications),
      (err: unknown) => setError(message(err)),
    );
  }, []);

  const change = async (key: keyof NotificationPreferences, next: boolean) => {
    setSaving(true);
    setError(null);
    setTested(null);
    try {
      const config = await patchDaemonConfig({ notifications: { [key]: next } });
      setPreferences(config.notifications);
      onConfigSynced(config);
    } catch (err) {
      setError(message(err));
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    setError(null);
    setTested(null);
    try {
      const result = await sendTestNotification();
      setTested(
        result.sent
          ? "Sent. If nothing appeared, allow Gomsoon in System Settings → Notifications."
          : `Not sent: ${result.reason}`,
      );
    } catch (err) {
      setError(message(err));
    } finally {
      setTesting(false);
    }
  };

  const off = preferences?.enabled === false;
  const row = ({ key, control, label, description }: Row) => (
    <div key={key} className={rowClass(control)} data-control-id={control} tabIndex={-1}>
      <div>
        <div className="gm-setting-label">{label}</div>
        <div className="gm-setting-desc">{description}</div>
      </div>
      <ToggleSwitch
        label={label}
        checked={preferences?.[key] ?? false}
        disabled={!preferences || saving || (key !== "enabled" && off)}
        onChange={(next) => void change(key, next)}
      />
    </div>
  );

  return (
    <div className="gm-setting-stack">
      {error && (
        <div className="gm-banner error" role="alert">
          <span>{error}</span>
        </div>
      )}
      {row(MAIN)}
      <h2 className="gm-section-label">Tell me when an agent is</h2>
      {EVENTS.map(row)}
      <h2 className="gm-section-label">From agents</h2>
      {row(AGENT_MESSAGES)}
      <h2 className="gm-section-label">From plugins</h2>
      {row(PLUGIN_MESSAGES)}
      <h2 className="gm-section-label">Check</h2>
      <div
        className={rowClass("ctrl-notifications-test")}
        data-control-id="ctrl-notifications-test"
        tabIndex={-1}
      >
        <div>
          <div className="gm-setting-label">Test notification</div>
          <div className="gm-setting-desc" role="status">
            {tested ?? "Shows one notification now."}
          </div>
        </div>
        <button
          type="button"
          className="gm-ghost-btn"
          disabled={!preferences || off || testing}
          onClick={() => void test()}
        >
          Send test
        </button>
      </div>
    </div>
  );
}
