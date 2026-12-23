/** Opens what a notification was about, which the Mac app names in the page fragment. */
import type { NotificationTarget } from "@gomsoon/protocol";

interface TargetWindow {
  location: { hash: string; pathname: string; search: string };
  history: { replaceState(data: unknown, unused: string, url: string): void };
  addEventListener(type: "hashchange", listener: () => void): void;
  removeEventListener(type: "hashchange", listener: () => void): void;
}

function parse(hash: string): NotificationTarget | null {
  const match = /^#(chat|schedule)=([A-Za-z0-9-]{1,200})$/.exec(hash);
  if (!match) return null;
  return match[1] === "chat"
    ? { type: "chat", chatId: match[2]! }
    : { type: "schedule", scheduleId: match[2]! };
}

export function subscribeNotificationTargets(
  win: TargetWindow,
  onTarget: (target: NotificationTarget) => void,
): () => void {
  const read = () => {
    const target = parse(win.location.hash);
    if (!target) return;
    // Cleared, so that the same notification can be opened again.
    win.history.replaceState({}, "", `${win.location.pathname}${win.location.search}`);
    onTarget(target);
  };
  win.addEventListener("hashchange", read);
  read();
  return () => win.removeEventListener("hashchange", read);
}
