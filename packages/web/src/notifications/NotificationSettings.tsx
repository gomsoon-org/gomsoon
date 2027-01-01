/** The settings page for what this Mac notifies about. A switch applies as soon as it is flipped. */
import { useEffect, useState } from "react";
import type {
  NotificationPreferences,
  PairedDevice,
  PairedPhoneNotification,
  RedactedDaemonConfig,
} from "@gomsoon/protocol";
import {
  fetchDaemonConfig,
  fetchPairedPhoneNotifications,
  patchDaemonConfig,
  patchPairedPhoneNotifications,
  sendTestNotification,
} from "../api";
import { ToggleSwitch } from "../settings/ToggleSwitch";
import { NotificationRows, type NotificationRow } from "./NotificationRows";
import { NotificationSoundRow } from "./NotificationSoundRow";

const MAIN: NotificationRow = {
  key: "enabled",
  control: "ctrl-notifications-all",
  label: "Notifications on this Mac",
  description: "Turning this off silences everything below.",
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function NotificationSettings({
  rowClass,
  onConfigSynced,
  pairedDevices,
}: {
  rowClass: (controlId: string) => string;
  onConfigSynced: (config: RedactedDaemonConfig) => void;
  pairedDevices?: PairedDevice[] | null;
}) {
  const [preferences, setPreferences] = useState<NotificationPreferences | null>(null);
  const [pairedPhones, setPairedPhones] = useState<PairedPhoneNotification[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [savingPhones, setSavingPhones] = useState<Record<string, boolean>>({});
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pairedDevicesKey = pairedDevices?.map((d) => `${d.id}:${d.name}`).join("|") ?? "";

  useEffect(() => {
    fetchDaemonConfig().then(
      (config) => setPreferences(config.notifications),
      (err: unknown) => setError(message(err)),
    );
  }, []);

  useEffect(() => {
    let active = true;
    fetchPairedPhoneNotifications().then(
      ({ phones }) => {
        if (active) setPairedPhones(phones);
      },
      (err: unknown) => {
        if (active) setError(message(err));
      },
    );
    return () => {
      active = false;
    };
  }, [pairedDevicesKey]);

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

  const changePhoneOnlyWhenAway = async (deviceId: string, next: boolean) => {
    setSavingPhones((prev) => ({ ...prev, [deviceId]: true }));
    setError(null);
    try {
      const updated = await patchPairedPhoneNotifications(deviceId, { onlyWhenAway: next });
      setPairedPhones((prev) =>
        prev
          ? prev.map((phone) =>
              phone.deviceId === deviceId
                ? { ...phone, preferences: updated.preferences }
                : phone,
            )
          : prev,
      );
    } catch (err) {
      setError(message(err));
    } finally {
      setSavingPhones((prev) => {
        const rest = { ...prev };
        delete rest[deviceId];
        return rest;
      });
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

  const phonesSection = (
    <>
      <h2 className="gm-section-label">Phones</h2>
      {pairedPhones === null ? (
        <div
          className={rowClass("ctrl-notifications-phones")}
          data-control-id="ctrl-notifications-phones"
          tabIndex={-1}
        >
          <div>
            <div className="gm-setting-label">Paired phones</div>
            <div className="gm-setting-desc">Loading paired phones…</div>
          </div>
        </div>
      ) : pairedPhones.length === 0 ? (
        <div
          className={rowClass("ctrl-notifications-phones")}
          data-control-id="ctrl-notifications-phones"
          tabIndex={-1}
        >
          <div>
            <div className="gm-setting-label">No paired phones</div>
            <div className="gm-setting-desc">
              Pair a phone in Remote access to control whether it stays silent while you use this
              Mac.
            </div>
          </div>
        </div>
      ) : (
        pairedPhones.map((phone, index) => {
          const controlId = index === 0 ? "ctrl-notifications-phones" : `ctrl-notifications-phone-${phone.deviceId}`;
          return (
            <div
              key={phone.deviceId}
              className={rowClass(controlId)}
              data-control-id={controlId}
              tabIndex={-1}
            >
              <div>
                <div className="gm-setting-label">
                  {phone.name} · Only when away from Mac
                </div>
                <div className="gm-setting-desc">
                  {phone.preferences.enabled
                    ? "Skip alerts on this phone while you are using this Mac."
                    : "Notifications are off on this phone. When turned on, skip alerts while you are using this Mac."}
                </div>
              </div>
              <ToggleSwitch
                label={`${phone.name} — Only when away from Mac`}
                checked={phone.preferences.onlyWhenAway}
                disabled={Boolean(savingPhones[phone.deviceId])}
                onChange={(next) => void changePhoneOnlyWhenAway(phone.deviceId, next)}
              />
            </div>
          );
        })
      )}
    </>
  );

  return (
    <div className="gm-setting-stack">
      {error && (
        <div className="gm-banner error" role="alert">
          <span>{error}</span>
        </div>
      )}
      <NotificationRows
        main={MAIN}
        preferences={preferences}
        disabled={saving}
        rowClass={rowClass}
        onChange={(key, next) => void change(key, next)}
        sound={<NotificationSoundRow className={rowClass("notification-sound")} />}
        afterSound={phonesSection}
        test={{
          note: tested ?? "Shows one notification now.",
          disabled: testing,
          send: () => void test(),
        }}
      />
    </div>
  );
}
