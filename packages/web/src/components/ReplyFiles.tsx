import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { createPortal } from "react-dom";
import { AnswerSheet } from "./AnswerSheet";
import { ReplyPage } from "./ReplyPage";
import { RichTextPreview } from "./RichTextPreview";
import type { OpenFile } from "./ChatPanels";
import { copyText, ICONS, LinkMenu, OUTSIDE_HINT, type Point } from "./LinkMenu";
import type { PromptDraft } from "./prompt-choices";
import { detectPreviewKind, isHtmlFilePath, isOfficeFilePath, isPreviewableFilePath, officeExtensionLabel } from "../lib/file-preview";
import { usePageFind, type FindRequest } from "../lib/page-find";
import { parseReport, parseSheet, type Sheet, type Values } from "../lib/sheet";
import { changeSheet, sheetValues } from "../lib/sheet-draft";
import { getActiveRemoteHost, fetchReplyFile, replyVersion } from "../api";
import { useBackHandler } from "../lib/back-stack";
import { webTabs } from "../lib/web-links";

export const SheetContext = createContext<{
  sessionId: string;
  draft: PromptDraft;
  onDraftChange(draft:PromptDraft):void;
} | null>(null);
/** Opens a file beside the chat. Null where there is no room for that, as on a phone. */
export const FilePanelContext = createContext<((file: OpenFile) => void) | null>(null);
/** Opens a web page there. Null also outside the desktop app. */
export const WebPanelContext = createContext<((url: string) => void) | null>(null);
export type Source = { sessionId: string; messageId: string; remote?: string };
const Context = createContext<Source | null>(null);

export function ReplyFiles({ sessionId, messageId, children }: Source & { children: ReactNode }) {
  const remote = getActiveRemoteHost()?.deviceId;
  const source = useMemo(() => ({sessionId, messageId, remote}), [sessionId, messageId, remote]);
  return <Context.Provider value={source}>{children}</Context.Provider>;
}

export function useReplySource() {
  return useContext(Context);
}

type Loaded = { file: Blob; url: string; sheet: Sheet | null };
type FileError = { code?: string; message?: string };

const onHost = (source: Source) => source.remote === getActiveRemoteHost()?.deviceId;
const originOf = (source: Source, path: string, file?: Blob) =>
  JSON.stringify([source.remote, source.sessionId, source.messageId, path, file && replyVersion(file)]);

function useFile(source: Source, path: string, active: boolean) {
  const [loaded, setLoaded] = useState<Loaded>();
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<FileError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { remote, sessionId, messageId } = source;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let url: string | undefined;
    setFailed(false);
    setError(null);
    void fetchReplyFile(sessionId, messageId, path, controller.signal).then(async file => {
      const sheet = file.type === "text/html" && !isOfficeFilePath(path) ? parseSheet(await file.text()) : null;
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(file);
      setLoaded({ file, url, sheet });
    }).catch((err: unknown) => {
      if (controller.signal.aborted) return;
      setFailed(true);
      if (err && typeof err === "object") {
        const e = err as { code?: string; message?: string };
        setError({ code: e.code, message: e.message });
      }
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
      setLoaded(undefined);
    };
  }, [active, remote, sessionId, messageId, path, attempt]);
  return { loaded, failed, error, fail: () => setFailed(true), retry: () => setAttempt(n => n + 1) };
}

function ReportStatus({ report, values, onBack }: { report: Sheet; values: Values; onBack: () => void }) {
  const ids = report.questions.map(question => question.id);
  const answered = ids.filter(id => values[id]?.choices.some(Boolean) || values[id]?.note);
  const left = ids.filter(id => !answered.includes(id));
  const drafted = answered.filter(id => !values[id]!.sent).length;
  return <div className="reply-status">
    <span role="status" title={left.join(", ")}>
      <b>{drafted > 0 && "\u2713 "}{drafted} of {ids.length} in draft</b>
      {drafted < answered.length && ` \u00B7 ${answered.length - drafted} sent`}
      {left.length > 0 && ` \u00B7 ${left.length > 4 ? left.length : left.join(", ")} left`}
    </span>
    <button type="button" className="ws-btn primary" onClick={onBack}>Back to chat</button>
  </div>;
}

interface BodyProps {
  source: Source;
  path: string;
  name: string;
  file: Blob;
  url: string;
  find: FindRequest | null;
  /** Shows how far the answers are where the message box is out of sight. */
  onBack?: () => void;
}

/** An HTML page. The choices in a report go straight into the chat's draft, and back. */
function HtmlBody({ source, path, name, file, html, find, onBack }: Omit<BodyProps, "url"> & { html: string }) {
  const binding = useContext(SheetContext);
  const report = useMemo(() => parseReport(html), [html]);
  const draft = report && binding?.sessionId === source.sessionId && onHost(source) ? binding : null;
  const origin = originOf(source, path, file);
  const values = draft && sheetValues(draft.draft, origin);
  const answers = values && Object.fromEntries(Object.entries(values).map(([id, value]) => [id, value.choices[0] ?? ""]));
  // Answers given while a message is on its way belong to the next draft.
  const waiting = useRef<{ id: string; option: string; pressed: boolean }[]>([]);
  const flush = () => {
    if (!draft || !onHost(source) || !waiting.current.length) return;
    let next = draft.draft;
    for (const { id, option, pressed } of waiting.current.splice(0)) {
      if (!report!.questions.find(question => question.id === id)?.options.some(item => item.key === option)) continue;
      const old = sheetValues(next, origin)[id];
      // Only the chosen option can be taken back, and not once it was sent.
      if (!pressed && (old?.sent || old?.choices[0] !== option)) continue;
      next = changeSheet(next, origin, report!, id,
        { choices: [pressed ? option : ""], note: old && !old.sent ? old.note : "" });
    }
    if (next !== draft.draft) draft.onDraftChange(next);
  };
  useEffect(flush);
  const answer = (id: string, option: string, pressed: boolean) => {
    waiting.current.push({ id, option, pressed });
    flush();
  };
  return <>
    <ReplyPage html={html} name={name} answers={answers} onAnswer={answer} find={find}/>
    {onBack && values && <ReportStatus report={report!} values={values} onBack={onBack}/>}
  </>;
}

function DocumentBody({ file, url, name, ...rest }: BodyProps) {
  const [broken, setBroken] = useState(false);
  const [text, setText] = useState<string>();
  useEffect(() => {
    if (file.type.startsWith("text/")) void file.text().then(setText);
  }, [file]);
  if (file.type === "text/html") {
    if (text === undefined) return <p role="status">Loading…</p>;
    return <HtmlBody file={file} name={name} html={text} {...rest}/>;
  }
  const richKind = detectPreviewKind(rest.path, file.type);
  if (richKind && file.type.startsWith("text/")) {
    if (text === undefined) return <p role="status">Loading…</p>;
    return <RichTextPreview text={text} byteSize={file.size} kind={richKind} name={name} />;
  }
  if (file.type.startsWith("text/")) return <pre>{text}</pre>;
  if (file.type === "application/pdf") return <Pdf file={file} />;
  if (broken) return <p role="alert">Image unavailable.</p>;
  return <div className="reply-full-image"><img src={url} onError={() => setBroken(true)} alt={name} /></div>;
}

function OfficePreviewErrorCard({
  path,
  error,
  remote,
  onRetry,
}: {
  path: string;
  error: FileError | null;
  remote?: string;
  onRetry: () => void;
}) {
  const badge = officeExtensionLabel(path) ?? "OFFICE";
  const heading =
    error?.code === "office_runtime_unavailable"
      ? "Office preview unavailable"
      : error?.code === "office_file_encrypted"
        ? "Password-protected document"
        : "Unable to preview this Office document";
  const detail =
    error?.message ||
    "The isolated Office preview converter could not render this file. Other file previews are unaffected.";
  return (
    <div className="office-status-wrap">
      <div className="office-status-card" role="status">
        <span className="office-status-badge">{badge}</span>
        <h3>{heading}</h3>
        <p>{detail}</p>
        <div className="office-status-actions">
          <button type="button" className="ws-btn primary" onClick={onRetry}>Try again</button>
          {!remote && localLinks() && (
            <button type="button" className="ws-btn" data-local-path={path}>Open externally</button>
          )}
        </div>
      </div>
    </div>
  );
}

/** A file from a reply in the side panel. */
export function ReplyPane({ source, path, find }: { source: Source; path: string; find: FindRequest | null }) {
  const { loaded, failed, error, retry } = useFile(source, path, true);
  if (failed) {
    if (isOfficeFilePath(path) || error?.code?.startsWith("office_")) {
      return <OfficePreviewErrorCard path={path} error={error} remote={source.remote} onRetry={retry} />;
    }
    return <p role="alert">Unable to open this file.{" "}
      <button type="button" className="ws-btn" onClick={retry}>Try again</button>
      {!source.remote && localLinks() && <>{" "}<button type="button" className="ws-btn" data-local-path={path}>Open externally</button></>}</p>;
  }
  if (!loaded) return <p role="status">{isOfficeFilePath(path) ? "Converting document…" : "Loading…"}</p>;
  return <DocumentBody source={source} path={path} name={fileName(path)} file={loaded.file} url={loaded.url} find={find}/>;
}

export const fileName = (path: string) => path.split("/").pop() || path;

function Pdf({ file }: { file: Blob }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [page, setPage] = useState(1);
  const [count, setCount] = useState(0);
  const [failed, setFailed] = useState(false);
  const [doc, setDoc] = useState<import("pdfjs-dist/legacy/build/pdf.mjs").PDFDocumentProxy>();
  useEffect(() => {
    let disposed = false;
    let task: import("pdfjs-dist/legacy/build/pdf.mjs").PDFDocumentLoadingTask | undefined;
    void Promise.all([import("pdfjs-dist/legacy/build/pdf.mjs"), file.arrayBuffer()])
      .then(async ([pdf, data]) => {
        if (disposed) return;
        pdf.GlobalWorkerOptions.workerSrc = workerUrl;
        const assets = new URL("./pdf-assets/", document.baseURI).href;
        task = pdf.getDocument({
          data, isEvalSupported: false, cMapPacked: true,
          cMapUrl: assets + "cmaps/", standardFontDataUrl: assets + "standard_fonts/", wasmUrl: assets + "wasm/",
        });
        const result = await task.promise;
        if (!disposed) { setCount(result.numPages); setDoc(result); }
      }).catch(() => { if (!disposed) setFailed(true); });
    return () => { disposed = true; void task?.destroy(); };
  }, [file]);
  useEffect(() => {
    if (!doc) return;
    let disposed = false;
    let rendering: import("pdfjs-dist/legacy/build/pdf.mjs").RenderTask | undefined;
    void doc.getPage(page).then(async item => {
      if (disposed || !canvas.current) return;
      const base = item.getViewport({ scale: 1 });
      const viewport = item.getViewport({ scale: Math.min(2, 4096 / Math.max(base.width, base.height)) });
      canvas.current.width = viewport.width;
      canvas.current.height = viewport.height;
      rendering = item.render({ canvas: canvas.current, viewport });
      await rendering.promise;
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => { disposed = true; rendering?.cancel(); };
  }, [doc, page]);
  if (failed) return <p role="alert">Unable to display this PDF.</p>;
  return <><div className="reply-pdf"><canvas ref={canvas}/></div>
    <footer><button disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
      {count ? `${page} / ${count}` : "Loading…"}
      <button disabled={page >= count} onClick={() => setPage(page + 1)}>Next</button></footer></>;
}

export function ReplyFile({ source, path, label, image }: {
  source: Source; path: string; label: string; image: boolean;
}) {
  const binding = useContext(SheetContext);
  const openPanel = useContext(FilePanelContext);
  const [open, setOpen] = useState(false);
  const [visible, setVisible] = useState(false);
  const [menu, setMenu] = useState<Point | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const name = path.split("/").pop() || label;
  const html = isHtmlFilePath(path);
  const previewable = isPreviewableFilePath(path);
  const external = !source.remote && previewable && localLinks();
  const photo = image && /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i.test(name);
  const panel = photo ? null : openPanel;
  useBackHandler(open, () => setOpen(false));
  useEffect(() => {
    if (!photo || !button.current) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); } });
    observer.observe(button.current);
    return () => observer.disconnect();
  }, [photo]);
  const { loaded, failed, error, fail, retry } = useFile(source, path, open || visible);
  const sheet = loaded?.sheet;
  // An answer sheet opens in the chat, so an HTML file is read before it goes to the panel.
  const toPanel = open && panel && loaded && !sheet;
  useEffect(() => {
    if (!toPanel) return;
    setOpen(false);
    panel({ messageId: source.messageId, path, version: replyVersion(loaded.file) });
  }, [toPanel, panel, loaded, source.messageId, path]);
  const full = open && !sheet && !panel;
  useEffect(() => {
    if (!full) return;
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, [full]);
  const find = usePageFind(html ? path : null);
  const origin = originOf(source, path, loaded?.file);
  const available = binding && binding.sessionId === source.sessionId && onHost(source);
  const show = (next: boolean) => {
    // Read again on each click, as nothing says whether it changed.
    if (panel && !html) return panel({ messageId: source.messageId, path, version: String(Date.now()) });
    if (failed) retry();
    if (!panel || !failed) setOpen(next);
  };
  return <>
    <button ref={button} type="button" className={photo ? "reply-photo" : "ws-link ws-local-link reply-link"}
      data-outside-path={external ? path : undefined}
      onContextMenu={html && webTabs() ? event => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY }); } : undefined}
      onClick={event => { if (!external || !event.metaKey) show(!open); }}>
      {photo && loaded && !failed ? <img src={loaded.url} alt={label || name} onError={fail}/> : label || name}
      {photo && failed && " · Image unavailable"}
    </button>
    {menu && <LinkMenu at={menu} onClose={() => setMenu(null)} items={[
      { icon: ICONS.beside, label: "Open beside chat", run: () => show(true) },
      ...(external ? [{ icon: ICONS.outside, label: "Open in default browser", hint: OUTSIDE_HINT, "data-local-path": path }] : []),
      null,
      { icon: ICONS.copy, label: "Copy path", run: () => copyText(path) },
      ...(external ? [{ icon: ICONS.folder, label: "Show in Finder", "data-reveal-path": path }] : []),
    ]} />}
    {external &&
      <button type="button" className="ws-link ws-local-link" data-local-path={path}>Open externally</button>}
    {open && panel && failed && <span role="alert"> Unable to open this file. Click it to try again.</span>}
    {open && panel && !loaded && !failed && <span role="status">Loading…</span>}
    {open && sheet && (available ?
      <AnswerSheet sheet={sheet} values={sheetValues(binding.draft,origin)}
        onChange={(id,value) => {
          if (onHost(source)) binding.onDraftChange(changeSheet(binding.draft,origin,sheet,id,value));
        }} /> : <span role="status">Draft unavailable.</span>)}
    {full && createPortal(<dialog className="reply-viewer" ref={dialog} aria-label={name} onKeyDown={find.onKeyDown}
      onCancel={event => { event.preventDefault(); setOpen(false); }}>
      <header><button type="button" aria-label="Back to chat" onClick={() => setOpen(false)}>←</button>
        <strong>{name}</strong></header>
      {failed ? (
        isOfficeFilePath(path) || error?.code?.startsWith("office_") ? (
          <OfficePreviewErrorCard path={path} error={error} remote={source.remote} onRetry={retry} />
        ) : (
          <p role="alert">Unable to open this file.</p>
        )
      ) : loaded ?
        <DocumentBody source={source} path={path} name={name} file={loaded.file} url={loaded.url}
          find={find.request} onBack={() => setOpen(false)}/> :
        <p role="status">{isOfficeFilePath(path) ? "Converting document…" : "Loading…"}</p>}
    </dialog>, document.body)}
  </>;
}

/** The desktop app opens a file of this computer in its own program. */
export const localLinks = () =>
  Boolean((globalThis as { gomsoonDesktop?: { localLinks?: boolean } }).gomsoonDesktop?.localLinks);
