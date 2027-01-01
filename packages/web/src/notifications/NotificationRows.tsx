/** The switches for one device, the same on the Mac and on a phone. */
import type { ReactNode } from "react";
import type { NotificationPreferences } from "@gomsoon/protocol";
import { ToggleSwitch } from "../settings/ToggleSwitch";

export type NotificationRow = {
  key: keyof NotificationPreferences;
  control: string;
  label: string;
  description: string;
};

const EVENTS: NotificationRow[] = [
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

const AGENT_MESSAGES: NotificationRow = {
  key: "agentMessages",
  control: "ctrl-notifications-agent",
  label: "Agent messages",
  description: "Titles and text that an agent sends with notify_user.",
};

const PLUGIN_MESSAGES: NotificationRow = {
  key: "pluginMessages",
  control: "ctrl-notifications-plugin",
  label: "Plugin messages",
  description: "Titles and text that a plugin sends.",
};

export function NotificationRows({
  main,
  afterMain,
  preferences,
  disabled,
  mainDisabled = disabled,
  rowClass,
  onChange,
  test,
  sound,
  afterSound,
}: {
  /** The switch over all others. */
  main: NotificationRow;
  /** Optional device-specific row directly below the main switch. */
  afterMain?: ReactNode;
  preferences: NotificationPreferences | null;
  disabled: boolean;
  mainDisabled?: boolean;
  rowClass: (controlId: string) => string;
  onChange: (key: keyof NotificationPreferences, next: boolean) => void;
  test: { note: ReactNode; disabled: boolean; send: () => void };
  /** The sound switch, where the device has one of its own. */
  sound?: ReactNode;
  /** Optional section rendered below sound and above Check. */
  afterSound?: ReactNode;
}) {
  const off = preferences?.enabled === false;
  const row = ({ key, control, label, description }: NotificationRow) => (
    <div key={key} className={rowClass(control)} data-control-id={control} tabIndex={-1}>
      <div>
        <div className="gm-setting-label">{label}</div>
        <div className="gm-setting-desc">{description}</div>
      </div>
      <ToggleSwitch
        label={label}
        checked={preferences?.[key] ?? false}
        disabled={!preferences || (key === "enabled" ? mainDisabled : disabled || off)}
        onChange={(next) => onChange(key, next)}
      />
    </div>
  );

  return (
    <>
      {row(main)}
      {afterMain}
      <h2 className="gm-section-label">Tell me when an agent is</h2>
      {EVENTS.map(row)}
      <h2 className="gm-section-label">From agents</h2>
      {row(AGENT_MESSAGES)}
      <h2 className="gm-section-label">From plugins</h2>
      {row(PLUGIN_MESSAGES)}
      {sound}
      {afterSound}
      <h2 className="gm-section-label">Check</h2>
      <div
        className={rowClass("ctrl-notifications-test")}
        data-control-id="ctrl-notifications-test"
        tabIndex={-1}
      >
        <div>
          <div className="gm-setting-label">Test notification</div>
          <div className="gm-setting-desc" role="status">
            {test.note}
          </div>
        </div>
        <button
          type="button"
          className="gm-ghost-btn"
          disabled={!preferences || off || test.disabled}
          onClick={test.send}
        >
          {test.disabled ? "Sending…" : "Send test"}
        </button>
      </div>
    </>
  );
}
