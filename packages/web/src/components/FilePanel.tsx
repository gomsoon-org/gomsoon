import { useRef, useState } from "react";
import { getActiveRemoteHost } from "../api";
import type { PageFind } from "../lib/page-find";
import { fileKey, type OpenFile } from "./ChatPanels";
import { fileName, localLinks, ReplyPane } from "./ReplyFiles";

interface FileTabsProps {
  files: readonly OpenFile[];
  /** The tools this chat has: "diff", "terminal". */
  tools: readonly string[];
  view: string;
  diffCount: number;
  /** The files are on this computer, so its own programs can open them. */
  external: boolean;
  /** Only for a page, which can be searched. */
  find: PageFind | null;
  onView: (view: string) => void;
  onClose: (key: string) => void;
  onClosePanel: () => void;
}

/** The tabs of the side panel while files are open. */
export function FileTabs({ files, tools, view, diffCount, external, find, onView, onClose, onClosePanel }: FileTabsProps) {
  const shown = files.find(file => fileKey(file) === view);
  const tab = (key: string, label: string, title?: string) => (
    <button type="button" className="ws-btn" aria-pressed={view === key} title={title}
      ref={view === key ? node => { node?.scrollIntoView({ block: "nearest", inline: "nearest" }); } : undefined}
      onClick={() => onView(key)}>{label}</button>
  );
  return (
    <div className="reply-tabs" role="group" aria-label="Side panel" onKeyDown={find?.onKeyDown}>
      <div className="reply-tab-list">
        {tools.includes("diff") && <span>{tab("diff", `Diff (${diffCount})`)}</span>}
        {tools.includes("terminal") && <span>{tab("terminal", "Terminal")}</span>}
        {files.map(file => {
          const key = fileKey(file);
          const name = fileName(file.path);
          return <span key={key} className={view === key ? "active" : undefined}>
            {tab(key, name, file.path)}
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
      {shown && external && localLinks() && /\.html?$/i.test(shown.path) &&
        <button type="button" className="ws-btn" aria-label="Open externally" title="Open externally" data-local-path={shown.path}>↗</button>}
      <button type="button" className="ws-btn" aria-label="Close side panel" title="Close side panel" onClick={onClosePanel}>×</button>
    </div>
  );
}

/** Every file that was on view stays loaded, so its place and state are there on return. */
export function FilePanes({ sessionId, files, view, find }: {
  sessionId: string; files: readonly OpenFile[]; view: string; find: PageFind;
}) {
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  if (!seen.has(view)) setSeen(new Set(seen).add(view));
  const remote = useRef(getActiveRemoteHost()?.deviceId).current;
  return files.map(file => {
    const key = fileKey(file);
    return seen.has(key) && <section key={key + (file.version ?? "")} className="reply-pane" aria-label={fileName(file.path)}
      hidden={key !== view} onKeyDown={find.onKeyDown}>
      <ReplyPane source={{ sessionId, messageId: file.messageId, remote }} path={file.path}
        find={find.request?.file === key ? find.request : null} />
    </section>;
  });
}
