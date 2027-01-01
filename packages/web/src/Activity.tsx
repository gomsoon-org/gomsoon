import { useEffect, useState } from "react";
import type { ActivityRow } from "@gomsoon/protocol";
import { fetchActivity } from "./api";
import { MenuIcon, CloseIcon } from "./sidebar/SidebarIcons";
import "./activity.css";

type ChatTarget = { id: string; title: string };
type VisibleGroup = { key: string; target: ChatTarget | null; rows: ActivityRow[] };

type Props = {
  chats: Record<string, { title: string; archivedAt?: string | null; sideChat?: { parentSessionId: string } }>;
  connected: boolean;
  onOpenChat(id: string): void;
  onClose(): void;
  showSidebar?: () => void;
};

function duration(seconds: number) {
  if (seconds < 60) return seconds + "s";
  return Math.floor(seconds / 60) + "m " + String(seconds % 60).padStart(2, "0") + "s";
}

function Row({ row }: { row: ActivityRow }) {
  const mode = row.mode === "read" ? "Read" : row.mode === "wait" ? "Wait" : "Control";
  return (
    <li>
      <span>{row.target}</span>
      <span className={row.recent ? "recent" : row.mode}>
        {row.recent ? "Last " + mode.toLowerCase() : mode} · {row.action}
      </span>
      <span>{row.seconds == null ? "—" : duration(row.seconds) + (row.recent ? " ago" : "")}</span>
    </li>
  );
}

export function Activity({ chats, connected, onOpenChat, onClose, showSidebar }: Props) {
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof fetchActivity>> | null>();
  useEffect(() => {
    setSnapshot(undefined);
    if (!connected) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const next = await fetchActivity().catch(() => null);
      if (stopped) return;
      setSnapshot(next);
      timer = setTimeout(refresh, next ? 2000 : 5000);
    }
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [connected]);

  const resolveTarget = (id: string): ChatTarget | null => {
    const chat = chats[id];
    if (!chat || chat.archivedAt) return null;
    if (chat.sideChat) {
      const parent = chats[chat.sideChat.parentSessionId];
      if (!parent || parent.archivedAt) return null;
      return { id: chat.sideChat.parentSessionId, title: `${parent.title} · Side chat` };
    }
    return { id, title: chat.title };
  };

  const groups: VisibleGroup[] = connected
    ? (snapshot?.groups.flatMap((group): VisibleGroup[] => {
        if (group.sessionId === null) return [{ key: "unknown", target: null, rows: group.rows }];
        const target = resolveTarget(group.sessionId);
        return target ? [{ key: group.sessionId, target, rows: group.rows }] : [];
      }) ?? [])
    : [];
  const rows = groups.flatMap((g) => g.rows);
  const recent = rows.filter((r) => r.recent).length;
  return (
    <section className="gm-activity" aria-label="Activity">
      <header>
        {showSidebar && (
          <button className="sb-icon-btn" aria-label="Show sidebar" onClick={showSidebar}>
            <MenuIcon />
          </button>
        )}
        <h1>Activity</h1>
        <button className="sb-icon-btn" aria-label="Close activity" onClick={onClose}>
          <CloseIcon />
        </button>
      </header>
      <p role="status">
        {!connected
          ? "Disconnected"
          : snapshot === null
            ? "Could not load activity. Retrying…"
            : !snapshot
              ? "Checking activity…"
              : !rows.length
                ? "No activity detected"
                : rows.length - recent + " active · " + recent + " recent"}
      </p>
      {connected && snapshot?.partial && <p>Other processes could not be checked.</p>}
      {groups.map(({ key, target, rows }) => (
        <section key={key}>
          {target ? (
            <button className="activity-chat" onClick={() => onOpenChat(target.id)}>
              {target.title} <span aria-hidden>↗</span>
            </button>
          ) : (
            <h2>Unknown chat</h2>
          )}
          <ul>
            {rows.map((row, i) => (
              <Row key={i} row={row} />
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}
