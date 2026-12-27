/** The settings page for what this Mac notifies about. A switch applies as soon as it is flipped. */
import { useEffect, useState } from "react";
import type { NotificationPreferences, RedactedDaemonConfig } from "@gomsoon/protocol";
import { fetchDaemonConfig, patchDaemonConfig, sendTestNotification } from "../api";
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
        test={{
          note: tested ?? "Shows one notification now.",
          disabled: testing,
          send: () => void test(),
        }}
      />
    </div>
  );
}
