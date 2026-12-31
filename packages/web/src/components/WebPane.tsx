import { useEffect, useRef, useState } from "react";
import { isWebAddress, openOutside, toAddress } from "../lib/web-links";
import type { WebTab } from "./ChatPanels";
import { copyText, ICONS, WebLinkMenu, type Point } from "./LinkMenu";

/** What the app uses of Electron's tag for a page of its own. */
interface WebView extends HTMLElement {
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  stop(): void;
}
type ViewEvent = Event & {
  url: string; title: string; isMainFrame: boolean; validatedURL: string; errorCode: number; errorDescription: string;
  params: Point & { linkURL: string };
};
const REPLACED = -3;

/** A web page in the side panel, with its address above it. */
export function WebPane({ tab, onChange }: { tab: WebTab; onChange: (change: Partial<WebTab>) => void }) {
  const view = useRef<WebView>(null);
  const input = useRef<HTMLInputElement>(null);
  // The page moves on by itself, so the tag gets an address only when the user asks for one.
  const [first] = useState(tab.url);
  const [typed, setTyped] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [state, setState] = useState({ back: false, forward: false, loading: true });
  const [failed, setFailed] = useState<string | null>(null);
  const [menu, setMenu] = useState<(Point & { href: string }) | null>(null);
  const change = useRef(onChange);
  change.current = onChange;

  useEffect(() => {
    const page = view.current!;
    const moved = (url: string) => { if (isWebAddress(url)) change.current({ url }); };
    const settle = () => {
      try {
        setState({ back: page.canGoBack(), forward: page.canGoForward(), loading: false });
      } catch { /* The page is not there yet. A later event brings the same news. */ }
    };
    const on: Record<string, (event: ViewEvent) => void> = {
      "did-start-loading": () => setState(old => ({ ...old, loading: true })),
      "did-stop-loading": settle,
      "did-navigate": ({ url }) => { setFailed(null); moved(url); },
      "did-navigate-in-page": ({ url, isMainFrame }) => { if (isMainFrame) { moved(url); settle(); } },
      "page-title-updated": ({ title }) => change.current({ title }),
      "did-fail-load": ({ isMainFrame, errorCode, errorDescription, validatedURL }) => {
        if (!isMainFrame || errorCode === REPLACED) return;
        change.current({ title: undefined });
        moved(validatedURL);
        setFailed(errorDescription || `error ${errorCode}`);
      },
      "render-process-gone": () => setFailed("the page stopped working"),
      "context-menu": ({ params }) => {
        if (!isWebAddress(params.linkURL)) return;
        // Electron counts from the corner of the window, not of the page.
        setMenu({ x: params.x, y: params.y, href: params.linkURL });
      },
    };
    for (const [type, listener] of Object.entries(on)) page.addEventListener(type, listener as (event: Event) => void);
    return () => { for (const [type, listener] of Object.entries(on)) page.removeEventListener(type, listener as (event: Event) => void); };
  }, []);

  const go = (url: string) => {
    setFailed(null);
    setTyped(null);
    setInvalid(false);
    change.current({ url, title: undefined });
    view.current!.setAttribute("src", url);
  };
  const submit = () => {
    const url = toAddress(typed ?? tab.url);
    if (!url) return setInvalid(true);
    go(url);
    input.current!.blur();
  };
  const button = (label: string, icon: React.ReactNode, run: () => void, disabled = false) => (
    <button type="button" className="ws-btn" aria-label={label} title={label} disabled={disabled} onClick={run}>{icon}</button>
  );
  return <>
    <div className="reply-address">
      {button("Back", ICONS.back, () => view.current!.goBack(), !state.back)}
      {button("Forward", ICONS.forward, () => view.current!.goForward(), !state.forward)}
      {state.loading && !failed ? button("Stop loading", ICONS.stop, () => view.current!.stop())
        : button("Reload", ICONS.reload, () => failed ? go(tab.url) : view.current!.reload())}
      <div className="reply-address-field">
        <input ref={input} aria-label="Address" aria-invalid={invalid} spellCheck={false} autoComplete="off"
          value={typed ?? tab.url}
          onChange={event => { setTyped(event.target.value); setInvalid(false); }}
          // A first click selects all of it. The browser would put the caret there instead.
          onMouseDown={event => {
            if (document.activeElement === event.currentTarget) return;
            event.preventDefault();
            event.currentTarget.focus();
          }}
          onFocus={event => event.currentTarget.select()}
          // Another window may take the focus for a while. Then the field stays the active element,
          // which shows only after the event when the focus goes into the page.
          onBlur={event => {
            const field = event.currentTarget;
            setTimeout(() => {
              if (document.activeElement === field) return;
              setTyped(null);
              setInvalid(false);
            });
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") submit();
            else if (event.key === "Escape") {
              setTyped(null);
              setInvalid(false);
              event.currentTarget.blur();
            } else return;
            event.preventDefault();
            event.stopPropagation();
          }} />
        {button("Copy address", ICONS.copy, () => copyText(tab.url))}
      </div>
      {button("Open externally", ICONS.outside, () => openOutside(tab.url))}
    </div>
    {invalid && <p role="alert">Enter a web address, such as example.com.</p>}
    {failed && <p role="alert">Unable to open this page: {failed}.{" "}
      <button type="button" className="ws-btn" onClick={() => go(tab.url)}>Try again</button></p>}
    <webview ref={view as never} className="web-page" src={first} partition="persist:web-tabs"
      // The app gets each new window as a tab. Without this the tag drops them unheard. React
      // writes only text to an attribute that it does not know.
      allowpopups={"true" as never} hidden={!!failed} />
    {menu && <WebLinkMenu href={menu.href} at={menu} onClose={() => setMenu(null)} />}
  </>;
}
