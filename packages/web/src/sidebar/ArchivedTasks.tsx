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

export function ArchivedTasks({ rows, back, open, restore, busy, error, retry, loading }: {
  rows: ReturnType<typeof groupTasks>;
  back(): void;
  open(id: string): void;
  restore(id: string): void;
  busy: boolean;
  error: string;
  retry(): void;
  loading: boolean;
}) {
  const [query, setQuery] = useState("");
  const find = query.trim().toLowerCase();
  const matches = rows.filter(row => [row.project, ...row.chats.map(c => c.title)]
    .some(text => text.toLowerCase().includes(find)));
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
          return <div key={first.id} className="sb-task">
            <button className="sb-task-open" onClick={() => open(first.id)}>
              <span>{first.title}</span><small>{project} · {new Date(date).toLocaleDateString()}</small>
            </button>
            <button className="sb-restore" disabled={busy} aria-label={`Restore ${first.title}`}
              onClick={() => restore(first.id)}>Restore</button>
            {chats.length > 1 && <details><summary>{chats.length} chats</summary>
              {chats.map(c => <button key={c.id} className="sb-destination" onClick={() => open(c.id)}>{c.title}</button>)}
            </details>}
          </div>;
        })}
      </>}
  </nav>;
}
