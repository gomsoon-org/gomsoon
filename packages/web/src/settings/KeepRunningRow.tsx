/** Whether the local daemon stays running in the background after quitting the Mac app. */
import { useEffect, useState } from "react";
import { ToggleSwitch } from "./ToggleSwitch";

export interface DesktopSettingsBridge {
  get(): Promise<{ keepRunningAfterQuit: boolean }>;
  set(patch: { keepRunningAfterQuit: boolean }): Promise<{ keepRunningAfterQuit: boolean }>;
}

function desktopSettingsBridge(): DesktopSettingsBridge | undefined {
  return (globalThis as { gomsoonDesktop?: { desktopSettings?: DesktopSettingsBridge } }).gomsoonDesktop
    ?.desktopSettings;
}

export function KeepRunningRow({ className }: { className: string }) {
  const bridge = desktopSettingsBridge();
  const [checked, setChecked] = useState(false);
  const [loaded, setLoaded] = useState(!bridge);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    bridge.get().then(
      (data) => {
        if (cancelled) return;
        setChecked(data.keepRunningAfterQuit === true);
        setLoaded(true);
      },
      (err: unknown) => {
        if (cancelled) return;
        setError(message(err));
        setLoaded(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  const change = async (keepRunningAfterQuit: boolean) => {
    if (!bridge) return;
    setSaving(true);
    setError(null);
    try {
      const next = await bridge.set({ keepRunningAfterQuit });
      setChecked(next.keepRunningAfterQuit === true);
    } catch (err) {
      setError(message(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={className} data-control-id="ctrl-daemon-keep-running" tabIndex={-1}>
      <div>
        <div className="gm-setting-label">Keep daemon running after quit</div>
        <div className="gm-setting-desc">
          Leave the local daemon running for schedules, active agents, and paired phones when you quit the app (⌘Q).
          Use Gomsoon → Quit and Stop Daemon (⌥⌘Q) to stop both.
          {!bridge && " Available in the Mac app."}
        </div>
        {error && (
          <div className="gm-field-error" role="alert">
            {error}
          </div>
        )}
      </div>
      <ToggleSwitch
        label="Keep daemon running after quit"
        checked={checked}
        disabled={!bridge || !loaded || saving}
        onChange={(next) => void change(next)}
      />
    </div>
  );
}
