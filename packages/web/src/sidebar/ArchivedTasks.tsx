import { useState } from "react";
import type { ArchivedWorkspace } from "../api";

export interface ArchivedChat {
  id: string;
  title: string;
  workspaceId: string;
  archivedAt: string;
  updatedAt: string;
}

export function groupTasks(chats: ArchivedChat[], groups: ArchivedWorkspace[], names: Map<string, string>) {
  const membership = new Map<string, ArchivedWorkspace>();
  for (const group of groups) for (const id of group.sessionIds) membership.set(id, group);
  const rows = new Map<string, { chats: ArchivedChat[]; project: string; date: string }>();
  for (const chat of chats) {
    const group = membership.get(chat.id);
    const key = group ? "group:" + group.id : "chat:" + chat.id;
    const row = rows.get(key) ?? {
      chats: [], project: group?.name ?? names.get(chat.workspaceId) ?? "Recents",
      date: group?.archivedAt ?? chat.archivedAt,
    };
    row.chats.push(chat);
    rows.set(key, row);
  }
  for (const row of rows.values()) row.chats.sort((a,b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return [...rows.values()].sort((a,b) => Date.parse(b.date) - Date.parse(a.date));
}

export function ArchivedTasks({ rows, back, open, restore, onDeleteChat, busy, error, retry, loading }: {
  rows: ReturnType<typeof groupTasks>;
  back(): void;
  open(id: string): void;
  restore(id: string): void;
  onDeleteChat(id: string, title: string): void;
  busy: boolean;
  error: string;
  retry(): void;
  loading: boolean;
}) {
  const [query, setQuery] = useState("");
  const find = query.trim().toLowerCase();
  const matches = rows.filter(row => [row.project, ...row.chats.map(c => c.title)]
    .some(text => text.toLowerCase().includes(find)));
  const deleteButton = (chat: ArchivedChat, label = chat.title) => (
    <button type="button" className="sb-task-delete" disabled={busy}
      aria-label={`Delete ${label}`} title="Delete chat…"
      onClick={() => onDeleteChat(chat.id, label)}>
      <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
        <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />
      </svg>
    </button>
  );
  return <nav aria-label="Archived tasks" className="sb-archive">
    <button className="sb-destination" onClick={back}>‹ Back to chats</button>
    <input type="search" aria-label="Search archived tasks" placeholder="Search archived tasks"
      value={query} onChange={e => setQuery(e.target.value)} />
    {error ? <div role="alert">{error} <button className="sb-destination" onClick={retry}>Retry</button></div>
      : loading ? <p role="status">Loading archived tasks…</p>
      : !matches.length ? <p role="status">{find ? "No matching tasks" : "No archived tasks"}</p>
      : <><div className="sb-section-label">Recently archived</div>
        {matches.map(({ chats, project, date }) => {
          const first = chats[0]!;
          const counts = new Map<string, number>();
          for (const { title } of chats) counts.set(title, (counts.get(title) ?? 0) + 1);
          return <div key={first.id} className="sb-task">
            <button className="sb-task-open" onClick={() => open(first.id)}>
              <span>{first.title}</span><small>{project} · {new Date(date).toLocaleDateString()}</small>
            </button>
            <button className="sb-restore" disabled={busy} aria-label={`Restore ${first.title}`}
              onClick={() => restore(first.id)}>Restore</button>
            {chats.length === 1 ? deleteButton(first) : <details><summary>{chats.length} chats</summary>
              {chats.map((chat, index) => {
                const label = counts.get(chat.title)! > 1
                  ? `${chat.title} (${index + 1}/${chats.length})` : chat.title;
                return <div key={chat.id} className="sb-task-chat">
                  <button className="sb-destination" onClick={() => open(chat.id)}>{label}</button>
                  {deleteButton(chat, label)}
                </div>;
              })}
            </details>}
          </div>;
        })}
      </>}
  </nav>;
}
