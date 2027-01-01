import { Capacitor } from "@capacitor/core";
/** The settings page for what this phone notifies about. A switch applies as soon as it is flipped. */
import { useEffect, useState } from "react";
import { ToggleSwitch } from "../settings/ToggleSwitch";
import { NotificationRows, type NotificationRow } from "./NotificationRows";
import type { PhoneNotifications } from "./phone";
import { usePhoneNotifications } from "./this-phone";

const MAIN: NotificationRow = {
  key: "enabled",
  control: "ctrl-notifications-all",
  label: "Notifications on this phone",
  description: "They arrive while Gomsoon is closed. Other devices keep their own settings.",
};

export function PhoneNotificationSettings({
  phone,
  rowClass,
}: {
  phone: PhoneNotifications;
  rowClass: (controlId: string) => string;
}) {
  const { available, permission, preferences, busy, error } = usePhoneNotifications(phone);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<string | null>(null);

  useEffect(() => void phone.refresh(), [phone]);

  const test = async () => {
    setTesting(true);
    setTested(null);
    try {
      const result = await phone.sendTest();
      setTested(result.sent ? "Sent to this phone." : `Not sent: ${result.reason}`);
    } catch (err) {
      setTested(`Not sent: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTesting(false);
    }
  };

  const system = Capacitor.getPlatform() === "ios" ? "iOS" : "Android";
  const blocked = permission === "denied";
  const loading = available && !preferences && !error;
  const effectiveEnabled = Boolean(preferences?.enabled && available && permission === "granted");
  return (
    <div className="gm-setting-stack">
      {!available ? (
        <div className="gm-banner error" role="alert">
          <span>Notifications need Google Play services, which this phone does not have.</span>
        </div>
      ) : (
        blocked && (
          <div className="gm-banner error" role="alert">
            <span>{system} does not let Gomsoon send notifications.</span>
            <button type="button" className="gm-ghost-btn" onClick={() => void phone.openSettings()}>
              Open {system} settings
            </button>
          </div>
        )
      )}
      {available && error && (
        <div className="gm-banner error" role="alert">
          <span>{error}</span>
          <button type="button" className="gm-ghost-btn" onClick={() => void phone.refresh()}>
            Try again
          </button>
        </div>
      )}
      {loading ? (
        <div className="gm-setting-stack" role="status" aria-label="Loading">
          <div className="gm-skeleton-row" />
          <div className="gm-skeleton-row" />
          <div className="gm-skeleton-row" />
        </div>
      ) : (
        <NotificationRows
          main={MAIN}
          afterMain={
            <div
              className={rowClass("ctrl-notifications-only-when-away")}
              data-control-id="ctrl-notifications-only-when-away"
              tabIndex={-1}
            >
              <div>
                <div className="gm-setting-label">Only when away from Mac</div>
                <div className="gm-setting-desc">
                  Skip alerts on this phone while you are using your Mac.
                </div>
              </div>
              <ToggleSwitch
                label="Only when away from Mac"
                checked={preferences?.onlyWhenAway ?? true}
                disabled={!preferences || busy || !effectiveEnabled}
                onChange={(next) => {
                  setTested(null);
                  void phone.choose("onlyWhenAway", next);
                }}
              />
            </div>
          }
          // Nothing arrives while Android says no, whatever the Mac has.
          preferences={
            preferences && {
              ...preferences,
              enabled: effectiveEnabled,
            }
          }
          disabled={busy}
          mainDisabled={busy || !available || blocked}
          rowClass={rowClass}
          onChange={(key, next) => {
            setTested(null);
            if (key !== "enabled") void phone.choose(key, next);
            else void (next ? phone.turnOn() : phone.turnOff());
          }}
          test={{
            note: tested ?? "Sends one notification to this phone.",
            disabled: testing,
            send: () => void test(),
          }}
        />
      )}
    </div>
  );
}
