import { useId, useRef, useState, type ReactNode } from "react";
import { useBackHandler } from "../lib/back-stack";
import { ArrowLeftIcon, SearchIcon } from "../settings/icons";
import { ForkIcon, MenuIcon, MoreIcon } from "../sidebar/SidebarIcons";
import "./phone-chat.css";

export type PhoneView = "chat" | "diff" | "terminal" | "pr";

/** What the app itself offers from the one header row of a phone. */
export interface PhoneNav {
  onOpenSidebar: () => void;
  onSearch: () => void;
  hasUpdate: boolean;
  connected: boolean;
  connectionLabel: string;
}

export interface PhoneHeaderProps {
  nav: PhoneNav;
  title: string;
  /** The chat was forked from another. */
  forked?: boolean;
  /** True when OS write sandboxing (Workspace-Write) is active for this chat. */
  sandboxActive?: boolean;
  place: string;
  /** The model and permission, while their buttons under the message box have no room for names. */
  hiddenNames: string | null;
  view: PhoneView;
  onView: (view: PhoneView) => void;
  /** Non-null when a plugin workbench tab is active on phone. */
  pluginTitle?: string | null;
  /** Null when the chat has no folder to compare. */
  diffCount: number | null;
  showPr?: boolean;
  prNumber?: number | null;
  prFailingCount?: number;
  canUseTerminal: boolean;
  pendingCount: number;
  account: ReactNode;
  /** Something in the menu waits for an answer. */
  menuAlert?: string | null;
  subagentCount?: number;
  subagentAlert?: "needs_input" | "failed" | null;
  onOpenSubagents?: () => void;
  children?: ReactNode;
}

export function PhoneHeader({
  nav, title, forked, sandboxActive = false, place,hiddenNames, view, onView, pluginTitle = null, diffCount, showPr = false, prNumber = null, prFailingCount = 0, canUseTerminal, pendingCount, account, menuAlert, subagentCount = 0, subagentAlert = null, onOpenSubagents, children,
}: PhoneHeaderProps) {
  const menu = useRef<HTMLDivElement>(null);
  const menuId = `phone-menu-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [open, setOpen] = useState(false);
  const close = () => menu.current?.hidePopover?.();
  useBackHandler(open, close);
  const run = (action: () => void) => () => {
    close();
    action();
  };
  const files = `${diffCount} ${diffCount === 1 ? "file" : "files"}`;
  const inChat = !pluginTitle && view === "chat";
  const heading = pluginTitle
    ? pluginTitle
    : inChat
      ? title
      : view === "diff"
        ? `Diff (${diffCount ?? 0})`
        : view === "pr"
          ? prNumber ? `PR #${prNumber}` : "Pull Request"
          : "Terminal";
  const waiting = !inChat && pendingCount > 0;
  const about = inChat ? [hiddenNames, place] : [title];
  const detail = (!nav.connected && nav.connectionLabel ? [nav.connectionLabel, ...about]
    : waiting ? [`Needs approval (${pendingCount})`] : about).filter(Boolean).join(" · ");

  return (
    <header className="phone-header">
      {inChat ? (
        <button type="button" className="phone-icon"
          aria-label={nav.hasUpdate ? "Open sidebar (update available)" : "Open sidebar"} onClick={nav.onOpenSidebar}>
          <MenuIcon size={19} />
          {nav.hasUpdate && <span className="sb-update-dot" />}
        </button>
      ) : (
        <button type="button" className="phone-icon" aria-label="Back to chat" onClick={() => onView("chat")}>
          <ArrowLeftIcon size={20} />
        </button>
      )}
      <div className="phone-names">
        <h1 title={heading}>
          {inChat && forked && <ForkIcon size={14} />}
          <span className="phone-heading-text">{heading}</span>
          {inChat && sandboxActive && (
            <span
              className="phone-sandbox-badge"
              title="OS write sandbox active (Workspace-Write)"
              aria-label="OS write sandbox active"
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
              Sandbox
            </span>
          )}
        </h1>
        <p title={detail} role={nav.connected && !waiting ? undefined : "status"}>
          {(nav.connected || nav.connectionLabel || waiting) && <span className={`phone-dot${waiting ? " wait" : nav.connected ? "" : " off"}`} aria-hidden="true" />}
          {nav.connected && !waiting && <span className="sr-only">Live, </span>}
          {detail}
        </p>
      </div>
      {inChat && diffCount !== null && !hiddenNames && (
        <button type="button" className="phone-icon phone-diff" aria-label={`Diff, ${files}`} onClick={() => onView("diff")}>
          <DiffIcon /><b aria-hidden="true">{diffCount > 99 ? "99+" : diffCount}</b>
        </button>
      )}
      <button type="button" className="phone-icon" aria-label={menuAlert || subagentAlert ? `More (${menuAlert ?? "subagent needs attention"})` : "More"} popoverTarget={menuId}>
        <MoreIcon size={22} />
        {(menuAlert || subagentAlert) && <span className="sb-update-dot" />}
      </button>
      <div ref={menu} id={menuId} popover="auto" className="phone-menu" role="group" aria-label="Chat options"
        onToggle={event => { if (event.target === event.currentTarget) setOpen(event.newState === "open"); }}>
        {subagentCount > 0 && onOpenSubagents && (
          <button type="button" onClick={run(onOpenSubagents)}>
            <SubagentsIcon /><span>Subagents</span><small>{subagentCount}</small>
          </button>
        )}
        {showPr && (
          <button type="button" aria-current={view === "pr" || undefined} onClick={run(() => onView("pr"))}>
            <PrIcon />
            <span>Pull Request</span>
            <small>
              {prNumber
                ? prFailingCount > 0
                  ? `#${prNumber} · ${prFailingCount} failed`
                  : `#${prNumber}`
                : "No PR"}
            </small>
          </button>
        )}
        {diffCount !== null && <>
          <button type="button" aria-current={view === "diff" || undefined} onClick={run(() => onView("diff"))}>
            <DiffIcon /><span>Diff</span><small>{files}</small>
          </button>
          <button type="button" aria-current={view === "terminal" || undefined} disabled={!canUseTerminal}
            onClick={run(() => onView("terminal"))}>
            <TerminalIcon /><span>Terminal</span>
          </button>
        </>}
        <button type="button" onClick={run(nav.onSearch)}><SearchIcon size={20} /><span>Search everywhere</span></button>
        <div className="phone-menu-row"><AccountIcon />{account}</div>
        {children && <div className="phone-menu-more" onClick={close}>{children}</div>}
      </div>
    </header>
  );
}

const stroke = {
  width: 20, height: 20, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor",
  strokeWidth: 1.4, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true,
} as const;
const DiffIcon = () => <svg {...stroke}><path d="M8 3v6M5 6h6M5 12.5h6" /></svg>;
const AccountIcon = () => <svg {...stroke}><circle cx="8" cy="5.3" r="2.8" /><path d="M2.8 13.5c.6-2.6 2.6-4 5.2-4s4.6 1.4 5.2 4" /></svg>;
const TerminalIcon = () => <svg {...stroke}><path d="M2.5 4.5 6 8l-3.5 3.5M8 11.5h5.5" /></svg>;
const PrIcon = () => <svg {...stroke}><circle cx="4.5" cy="4" r="1.7" /><circle cx="4.5" cy="12" r="1.7" /><circle cx="11.5" cy="12" r="1.7" /><path d="M4.5 5.7v4.6M11.5 10.3V6.5a2 2 0 0 0-2-2H7.5" /></svg>;
const SubagentsIcon = () => <svg {...stroke}><circle cx="5.5" cy="5.5" r="2.2" /><circle cx="11.5" cy="10.5" r="2.2" /><path d="M7.3 6.8 9.7 9.2" /></svg>;
