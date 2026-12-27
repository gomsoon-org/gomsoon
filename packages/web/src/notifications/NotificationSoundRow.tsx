import { ToggleSwitch } from "../settings/ToggleSwitch";
import { useNotificationSound } from "./sound";

/** Nothing outside the Mac app. */
export function NotificationSoundRow({ className }: { className: string }) {
  const { enabled, setEnabled, available } = useNotificationSound();
  if (!available) return null;
  return (
    <>
      <h2 className="gm-section-label">Sound</h2>
      <div className={className} data-control-id="notification-sound" tabIndex={-1}>
        <div>
          <div className="gm-setting-label">Notification sound</div>
          <div className="gm-setting-desc">Play the system sound with each notification.</div>
        </div>
        <ToggleSwitch label="Notification sound" checked={enabled} onChange={setEnabled} />
      </div>
    </>
  );
}
