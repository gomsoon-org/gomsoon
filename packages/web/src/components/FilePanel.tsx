import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getActiveRemoteHost } from "../api";
import type { PageFind } from "../lib/page-find";
import { fileKey, isWebTab, type OpenTab, type WebTab } from "./ChatPanels";
import { copyText, ICONS } from "./LinkMenu";
import { fileName, localLinks, ReplyPane } from "./ReplyFiles";
import { WebPane } from "./WebPane";

export const WORKBENCH_TAB_DRAG_MIME = "text/gomsoon-workbench-tab";

function tabName(tab: OpenTab) {
  if (!isWebTab(tab)) return fileName(tab.path);
  return tab.title || new URL(tab.url).host;
}

export function SplitPaneIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
      <line x1="8" y1="2.5" x2="8" y2="13.5" />
    </svg>
  );
}

interface FileTabsProps {
  files: readonly OpenTab[];
  /** The tools this chat has: "diff", "pr", "terminal", "side", "subagents". */
  tools: readonly string[];
  view: string;
  diffCount: number;
  prNumber?: number | null;
  subagentCount?: number;
  /** Only for a page, which can be searched. */
  find: PageFind | null;
  paneRole?: "single" | "primary" | "secondary";
  canSplit?: boolean;
  onView: (view: string) => void;
  onClose: (key: string) => void;
  onClosePanel: () => void;
  onToggleSplit?: () => void;
  onCloseSplit?: () => void;
  onDropTab?: (key: string) => void;
}

/** The tabs of a workbench pane. */
export function FileTabs({
  files,
  tools,
  view,
  diffCount,
  prNumber,
  subagentCount,
  find,
  paneRole = "single",
  canSplit,
  onView,
  onClose,
  onClosePanel,
  onToggleSplit,
  onCloseSplit,
  onDropTab,
}: FileTabsProps) {
  const [dragOver, setDragOver] = useState(false);
  const splitEligible = canSplit ?? (tools.length + files.length >= 2);
  const barLabel =
    paneRole === "primary"
      ? "Left pane tabs"
      : paneRole === "secondary"
        ? "Right pane tabs"
        : "Side panel";

  const tab = (key: string, label: string, title?: string) => (
    <button
      type="button"
      className="ws-btn"
      aria-pressed={view === key}
      title={title}
      draggable={Boolean(onDropTab)}
      onDragStart={(event) => {
        if (!onDropTab) return;
        event.dataTransfer.setData(WORKBENCH_TAB_DRAG_MIME, key);
        event.dataTransfer.effectAllowed = "move";
      }}
      ref={view === key ? node => { node?.scrollIntoView({ block: "nearest", inline: "nearest" }); } : undefined}
      onClick={() => onView(key)}
    >
      {label}
    </button>
  );

  return (
    <div
      className={`reply-tabs${dragOver ? " is-drop-target" : ""}`}
      role="group"
      aria-label={barLabel}
      onKeyDown={find?.onKeyDown}
      onDragOver={(event) => {
        if (!onDropTab || !event.dataTransfer.types.includes(WORKBENCH_TAB_DRAG_MIME)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "move";
        if (!dragOver) setDragOver(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(false);
      }}
      onDrop={(event) => {
        if (!onDropTab) return;
        const key = event.dataTransfer.getData(WORKBENCH_TAB_DRAG_MIME);
        setDragOver(false);
        if (key) {
          event.preventDefault();
          event.stopPropagation();
          onDropTab(key);
        }
      }}
    >
      <div className="reply-tab-list">
        {tools.includes("plan") && <span>{tab("plan", "Plan")}</span>}
        {tools.includes("subagents") && <span>{tab("subagents", `Subagents (${subagentCount ?? 0})`)}</span>}
        {tools.includes("side") && <span>{tab("side", "Side chat")}</span>}
        {tools.includes("diff") && <span>{tab("diff", `Diff (${diffCount})`)}</span>}
        {tools.includes("pr") && <span>{tab("pr", prNumber ? `PR #${prNumber}` : "PR")}</span>}
        {tools.includes("terminal") && <span>{tab("terminal", "Terminal")}</span>}
        {files.map(file => {
          const key = fileKey(file);
          const name = tabName(file);
          return <span key={key} className={view === key ? "active" : undefined}>
            {tab(key, name, isWebTab(file) ? file.url : file.path)}
            <button type="button" className="ws-btn" aria-label={`Close ${name}`} onClick={() => onClose(key)}>×</button>
          </span>;
        })}
      </div>
      {find && <button type="button" className="ws-btn" aria-label="Find in page" title="Find in page"
        onClick={() => find.ask(0)}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3.5 3.5" strokeLinecap="round" />
        </svg>
      </button>}
      {paneRole === "single" && onToggleSplit && splitEligible && (
        <button
          type="button"
          className="ws-btn"
          aria-label="Split pane"
          title="Split pane"
          onClick={onToggleSplit}
        >
          <SplitPaneIcon />
        </button>
      )}
      {paneRole !== "single" && onCloseSplit ? (
        <button type="button" className="ws-btn" aria-label="Close split pane" title="Close split pane" onClick={onCloseSplit}>×</button>
      ) : (
        <button type="button" className="ws-btn" aria-label="Close side panel" title="Close side panel" onClick={onClosePanel}>×</button>
      )}
    </div>
  );
}

/** Where a file is, in the place where a web page has its address. */
function FileAddress({ path, external }: { path: string; external: boolean }) {
  return <div className="reply-address">
    <div className="reply-address-field">
      <span title={path}>{path}</span>
      <button type="button" className="ws-btn" aria-label="Copy path" title="Copy path" onClick={() => copyText(path)}>{ICONS.copy}</button>
    </div>
    {external && <button type="button" className="ws-btn" aria-label="Open externally" title="Open externally"
      data-local-path={path}>{ICONS.outside}</button>}
  </div>;
}

/** Every file that was on view stays loaded, so its place and state are there on return. */
export function FilePanes({
  sessionId,
  files,
  view,
  secondaryView = null,
  secondarySlot = null,
  find,
  onWebTab,
}: {
  sessionId: string;
  files: readonly OpenTab[];
  view: string;
  secondaryView?: string | null;
  secondarySlot?: HTMLElement | null;
  find: PageFind;
  onWebTab: (key: string, change: Partial<WebTab>) => void;
}) {
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  if (!seen.has(view) || (secondaryView && !seen.has(secondaryView))) {
    const next = new Set(seen);
    next.add(view);
    if (secondaryView) next.add(secondaryView);
    setSeen(next);
  }
  const remote = useRef(getActiveRemoteHost()?.deviceId).current;
  return files.map(file => {
    const key = fileKey(file);
    if (!seen.has(key)) return null;
    const inSecondary = Boolean(secondarySlot && secondaryView === key);
    const hidden = inSecondary ? false : key !== view;
    const pane = isWebTab(file) ? (
      <section key={key} className="reply-pane" aria-label={tabName(file)} hidden={hidden}>
        <WebPane tab={file} onChange={change => onWebTab(key, change)} />
      </section>
    ) : (
      <section key={key + (file.version ?? "")} className="reply-pane" aria-label={fileName(file.path)}
        hidden={hidden} onKeyDown={find.onKeyDown}>
        <FileAddress path={file.path} external={!remote && localLinks()} />
        <ReplyPane source={{ sessionId, messageId: file.messageId, remote }} path={file.path}
          find={find.request?.file === key ? find.request : null} />
      </section>
    );
    return inSecondary && secondarySlot ? createPortal(pane, secondarySlot, key + ":secondary") : pane;
  });
}
