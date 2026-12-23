/** Whether the Mac app opens at login, so that schedules run without anyone opening it. */
import { useEffect, useState } from "react";
import type { LoginItemStatus } from "@gomsoon/protocol";
import { fetchLoginItem, setLoginItem } from "../api";
import { ToggleSwitch } from "./ToggleSwitch";

export function LoginItemDescription({ status }: { status: LoginItemStatus | null }) {
  return (
    <div className="gm-setting-desc">
      Schedules then run without opening a window. Quitting the app (⌘Q) stops them until it is
      opened again.
      {status && !status.supported && " Available in the installed Mac app."}
      {status?.needsApproval &&
        " Allow Gomsoon in System Settings → General → Login Items to finish."}
    </div>
  );
}

export function LoginItemRow({ className }: { className: string }) {
  const [status, setStatus] = useState<LoginItemStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

  useEffect(() => {
    fetchLoginItem().then(setStatus, (err: unknown) => setError(message(err)));
  }, []);

  const change = async (openAtLogin: boolean) => {
    setSaving(true);
    setError(null);
    try {
      setStatus(await setLoginItem(openAtLogin));
    } catch (err) {
      setError(message(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={className} data-control-id="ctrl-daemon-login" tabIndex={-1}>
      <div>
        <div className="gm-setting-label">Open Gomsoon at login</div>
        <LoginItemDescription status={status} />
        {error && (
          <div className="gm-field-error" role="alert">
            {error}
          </div>
        )}
      </div>
      <ToggleSwitch
        label="Open Gomsoon at login"
        checked={status?.openAtLogin ?? false}
        disabled={saving || !status?.supported}
        onChange={(next) => void change(next)}
      />
    </div>
  );
}
