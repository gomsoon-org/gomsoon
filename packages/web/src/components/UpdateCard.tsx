import { useSyncExternalStore } from "react";
import { describeUpdate, startAppUpdates, type AppUpdates, type AppUpdateState } from "../lib/app-update";

const NO_UPDATE: AppUpdateState = { status: "none" };

// One updater for the page: every check and download goes through it.
let shared: AppUpdates | null | undefined;
const appUpdates = () => (shared === undefined ? (shared = startAppUpdates()) : shared);

const subscribe = (listener: () => void) => appUpdates()?.subscribe(listener) ?? (() => undefined);
const currentState = () => appUpdates()?.state() ?? NO_UPDATE;

export function useUpdateState(): AppUpdateState {
  return useSyncExternalStore(subscribe, currentState, () => NO_UPDATE);
}

/** Tells about a new version at the foot of the sidebar, with the button that installs it. */
export function UpdateCard() {
  const notice = describeUpdate(useUpdateState());
  if (!notice) return null;
  return (
    <div className="sb-update" role="status">
      <strong>{notice.title}</strong>
      <span>{notice.note}</span>
      <button
        type="button"
        className="gm-primary-btn"
        disabled={notice.busy}
        onClick={() => void appUpdates()?.apply()}
      >
        {notice.action}
      </button>
    </div>
  );
}
