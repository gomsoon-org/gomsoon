import { Capacitor } from "@capacitor/core";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { FindBarView } from "../command-center/FindInChat";
import type { FindRequest } from "../lib/page-find";
import guard from "../lib/page-guard.js?raw";
import { isWebAddress, linksInApp, openOutside, webTabs } from "../lib/web-links";
import { WebLinkMenu, type Point } from "./LinkMenu";
import { WebPanelContext } from "./ReplyFiles";

const POLICY = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'";
const OUTSIDE = /^(https?:\/\/|mailto:)/i;

function hostOf(href: string) {
  try { return new URL(href).hostname; } catch { return ""; }
}

type Found = { index: number; total: number; more: boolean };
interface ReplyPageProps {
  html: string;
  name: string;
  /** The chosen option of each question, or null while the page has no draft to write to. */
  answers?: Record<string, string> | null;
  onAnswer?: (id: string, option: string, pressed: boolean) => void;
  find?: FindRequest | null;
}

/** An HTML file from a reply. It stays isolated: no network, no access to the app, no windows. */
export function ReplyPage({ html, name, answers = null, onAnswer, find = null }: ReplyPageProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  // crypto.randomUUID is missing on plain-HTTP pages; getRandomValues is not.
  const [token] = useState(() => Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(36)).join("-"));
  // Counts what the page must hear about: it loaded, or it reported an answer.
  const [turn, setTurn] = useState(0);
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const input = useRef<HTMLInputElement>(null);

  // The page can read these, so they never carry the token.
  const post = useCallback((message: object) => frame.current?.contentWindow?.postMessage(message, "*"), []);
  const search = (next: string, step: FindRequest["step"] = 0) => {
    setQuery(next);
    if (!step) setFound(null);
    post({ find: { query: next, step } });
  };

  const openTab = useContext(WebPanelContext);
  const [menu, setMenu] = useState<(Point & { href: string }) | null>(null);
  const latest = useRef({ onAnswer, finding, query, openTab });
  latest.current = { onAnswer, finding, query, openTab };
  useEffect(() => {
    const listen = ({ data, source }: MessageEvent) => {
      if (!source || source !== frame.current?.contentWindow || data?.token !== token) return;
      if (data.ready) {
        setTurn(n => n + 1);
        if (webTabs()) post({ menus: true });
        if (latest.current.finding) post({ find: { query: latest.current.query, step: 0 } });
      }
      if (data.answer) {
        latest.current.onAnswer?.(data.answer.id, data.answer.option, data.answer.pressed === true);
        setTurn(n => n + 1);
      }
      if (data.found) setFound(data.found);
      if (data.key) frame.current.dispatchEvent(new KeyboardEvent("keydown", { ...data.key, bubbles: true, cancelable: true }));
      if (data.menu && isWebAddress(data.menu.href) && Number.isFinite(data.menu.x) && Number.isFinite(data.menu.y)) {
        const { left, top } = frame.current.getBoundingClientRect();
        setMenu({ x: left + data.menu.x, y: top + data.menu.y, href: data.menu.href });
      }
      if (typeof data.href !== "string" || !OUTSIDE.test(data.href)) return;
      // Android loads an address on the app's own host inside the app.
      if (Capacitor.isNativePlatform() && hostOf(data.href) === location.hostname) return;
      const { openTab } = latest.current;
      if (openTab && data.outside !== true && isWebAddress(data.href) && linksInApp()) openTab(data.href);
      else openOutside(data.href);
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, [token, post]);

  // While a message is on its way the draft is out of reach; the page keeps what it shows.
  const chosen = answers && JSON.stringify(answers);
  useEffect(() => {
    if (turn && chosen) post({ answers: JSON.parse(chosen) });
  }, [turn, chosen, post]);

  const seen = useRef<FindRequest | null>(null);
  useEffect(() => {
    if (!find || find === seen.current) return;
    seen.current = find;
    if (finding && find.step) return search(query, find.step);
    if (!finding) search(query);
    setFinding(true);
    input.current?.focus();
    input.current?.select();
  });
  useEffect(() => {
    if (!finding) return;
    input.current?.focus();
    input.current?.select();
  }, [finding]);
  const close = () => {
    setFinding(false);
    post({ find: { query: "", step: 0 } });
    frame.current?.focus();
  };

  return <div className="reply-page" onKeyDown={event => {
    if (!finding || event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }}>
    {finding && <FindBarView label="Find in page" query={query} position={found?.index ?? 0} total={found?.total ?? 0}
      complete={found !== null && !found.more} failed={false} inputRef={input}
      onQueryChange={next => search(next)} onPrevious={() => search(query, -1)} onNext={() => search(query, 1)}
      onClose={close} />}
    <iframe ref={frame} title={name} sandbox="allow-scripts" referrerPolicy="no-referrer"
      srcDoc={`<!doctype html><meta http-equiv="Content-Security-Policy" content="${POLICY}"><script>${guard.replace("TOKEN", token)}</script>${html}`} />
    {menu && <WebLinkMenu href={menu.href} at={menu} onClose={() => setMenu(null)} />}
  </div>;
}
