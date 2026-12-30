import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { createPortal } from "react-dom";
import { AnswerSheet } from "./AnswerSheet";
import type { PromptDraft } from "./prompt-choices";
import { parseSheet, type Sheet } from "../lib/sheet";
import { changeSheet, sheetValues } from "../lib/sheet-draft";
import { getActiveRemoteHost, fetchReplyFile, replyVersion } from "../api";
import { useBackHandler } from "../lib/back-stack";

export const SheetContext = createContext<{
  sessionId: string;
  draft: PromptDraft;
  onDraftChange(draft:PromptDraft):void;
} | null>(null);
type Source = { sessionId: string; messageId: string; remote?: string };
const Context = createContext<Source | null>(null);

export function ReplyFiles({ sessionId, messageId, children }: Source & { children: ReactNode }) {
  const remote = getActiveRemoteHost()?.deviceId;
  const source = useMemo(() => ({sessionId, messageId, remote}), [sessionId, messageId, remote]);
  return <Context.Provider value={source}>{children}</Context.Provider>;
}

export function useReplySource() {
  return useContext(Context);
}

function DocumentBody({ file, url, name }: { file: Blob; url: string; name: string }) {
  const [broken, setBroken] = useState(false);
  const [text, setText] = useState<string>();
  useEffect(() => {
    if (file.type.startsWith("text/")) void file.text().then(setText);
  }, [file]);
  if (file.type === "text/html") {
    if (text === undefined) return <p role="status">Loading…</p>;
    const policy = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'";
    return <iframe title={name} sandbox="allow-scripts" referrerPolicy="no-referrer"
      srcDoc={`<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">${text}`} />;
  }
  if (file.type === "text/plain") return <pre>{text}</pre>;
  if (file.type === "application/pdf") return <Pdf file={file} />;
  if (broken) return <p role="alert">Image unavailable.</p>;
  return <div className="reply-full-image"><img src={url} onError={() => setBroken(true)} alt={name} /></div>;
}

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
  const [sheet, setSheet] = useState<Sheet | null>(null);

  const [open, setOpen] = useState(false);
  const [visible, setVisible] = useState(false);
  const [loaded, setLoaded] = useState<{file: Blob; url: string}>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const name = path.split("/").pop() || label;
  const photo = image && /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i.test(name);
  useBackHandler(open, () => setOpen(false));
  useEffect(() => {
    if (!photo || !button.current) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); } });
    observer.observe(button.current);
    return () => observer.disconnect();
  }, [photo]);
  const active = open || visible;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let url: string | undefined;
    setFailed(false);
    void fetchReplyFile(source.sessionId, source.messageId, path, controller.signal).then(async file => {
      const parsed = file.type === "text/html" ? parseSheet(await file.text()) : null;
      if (controller.signal.aborted) return;
      setSheet(parsed);
      url = URL.createObjectURL(file);
      setLoaded({ file, url });
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
      setLoaded(undefined);
      setSheet(null);
    };
  }, [active, source.remote, source.sessionId, source.messageId, path, retry]);
  useEffect(() => {
    if (!open || sheet) return;
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, [open, sheet]);
  const origin = JSON.stringify([source.remote, source.sessionId, source.messageId, path, loaded?.file && replyVersion(loaded.file)]);
  const available = binding && binding.sessionId === source.sessionId && source.remote === getActiveRemoteHost()?.deviceId;
  return <>
    <button ref={button} type="button" className={photo ? "reply-photo" : "ws-link ws-local-link reply-link"}
      onClick={() => { if (failed) setRetry(n => n + 1); setOpen(!open); }}>
      {photo && loaded && !failed ? <img src={loaded.url} alt={label || name} onError={() => setFailed(true)}/> : label || name}
      {photo && failed && " · Image unavailable"}
    </button>
    {!source.remote && /\.html?$/i.test(path) && (globalThis as {gomsoonDesktop?: {localLinks?: boolean}}).gomsoonDesktop?.localLinks &&
      <button type="button" className="ws-link ws-local-link" data-local-path={path}>Open externally</button>}
    {open && sheet && (available ?
      <AnswerSheet sheet={sheet} values={sheetValues(binding.draft,origin)}
        onChange={(id,value) => {
          if (source.remote === getActiveRemoteHost()?.deviceId)
            binding.onDraftChange(changeSheet(binding.draft,origin,sheet,id,value));
        }} /> : <span role="status">Draft unavailable.</span>)}
    {open && !sheet && createPortal(<dialog className="reply-viewer" ref={dialog} aria-label={name}
      onCancel={event => { event.preventDefault(); setOpen(false); }}>
      <header><button type="button" aria-label="Back to chat" onClick={() => setOpen(false)}>←</button>
        <strong>{name}</strong></header>
      {failed ? <p role="alert">Unable to open this file.</p> : loaded ?
        <DocumentBody {...loaded} name={name}/> : <p role="status">Loading…</p>}
    </dialog>, document.body)}
  </>;
}
