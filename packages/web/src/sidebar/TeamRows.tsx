import type { TeamNavigation, TeamProject } from "../team/sidebar";

export function TeamIcon() {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#85cafe"
    strokeWidth="1.8" style={{ flexShrink: 0 }} role="img" aria-label="Shared project">
    <circle cx="9" cy="8" r="4" />
    <path d="M2 21v-2q0-5 7-5t7 5v2M16 4q7 4 0 8m2 3q4 1 4 6" />
  </svg>;
}

export function TeamRows({ project, navigation, compact, archived, close }: {
  project: TeamProject;
  navigation: TeamNavigation;
  compact: boolean;
  archived: boolean;
  close?: () => void;
}) {
  const selected = navigation.selected;
  const chats = project.chats.filter(c => archived || !c.archived);
  if (project.unavailable === "Loading…") return <div className="sb-empty-note" role="status">Loading…</div>;
  if (project.unavailable) return <button type="button" className="sb-menu-item"
    onClick={project.unavailable === "Retry" ? navigation.retry : project.manage}>{project.unavailable}</button>;
  if (!chats.length) return <div className="sb-empty-note">No chats</div>;
  return <div className="sb-rows-list">{chats.map(c => {
    const running = project.running.has(c.chat);
    const active = selected?.share === project.share && selected.owner === project.owner &&
      selected.target?.tree === c.tree && selected.target.chat === c.chat;
    return <div key={c.chat} className={["sb-row", compact && "sb-row-compact",
      active && "sb-row-selected", c.archived && "sb-row-archived"].filter(Boolean).join(" ")}>
      <button type="button" className="sb-row-main" aria-current={active ? "page" : undefined}
        onClick={() => { project.open({ tree: c.tree, chat: c.chat }); close?.(); }}>
        <span className="sb-row-text"><span className="sb-row-title">{c.title}</span></span>
        {c.archived ? <span>Archived</span> : (
          <span className={`sb-session-status is-${running ? "active" : "idle"}`}>
            <span aria-hidden="true" />{running ? "Running" : "Idle"}
          </span>
        )}
      </button>
    </div>;
  })}</div>;
}
