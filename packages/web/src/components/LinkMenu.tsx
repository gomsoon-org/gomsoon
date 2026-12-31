import { useContext, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { isWebAddress, linksInApp, openOutside, webTabs } from "../lib/web-links";
import { WebPanelContext } from "./ReplyFiles";

const drawing = (path: ReactNode) => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{path}</svg>
);
export const ICONS = {
  beside: drawing(<><rect x="1.5" y="2.5" width="13" height="11" rx="1.5" /><path d="M8 2.5v11" /></>),
  outside: drawing(<path d="M12.5 9v4a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1h4M10 2h4v4M14 2 7.5 8.5" />),
  copy: drawing(<><rect x="5.5" y="5.5" width="8.5" height="8.5" rx="1.5" /><path d="M10.5 5.5V3.5a1.5 1.5 0 0 0-1.5-1.5H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2" /></>),
  folder: drawing(<path d="M1.5 4a1 1 0 0 1 1-1h3.3l1.5 1.7h6.2a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" />),
  back: drawing(<path d="M10 3 5 8l5 5" />),
  forward: drawing(<path d="m6 3 5 5-5 5" />),
  reload: drawing(<path d="M13.5 8a5.5 5.5 0 1 1-1.7-4M13.5 2v3h-3" />),
  stop: drawing(<path d="m4 4 8 8M12 4l-8 8" />),
};

export const copyText = (text: string) => void navigator.clipboard?.writeText(text).catch(() => undefined);

export type Point = { x: number; y: number };
export interface LinkMenuItem {
  icon: ReactNode;
  label: string;
  hint?: string;
  run?: () => void;
  /** Paths that the desktop bridge opens or shows on a real click. */
  "data-local-path"?: string;
  "data-reveal-path"?: string;
}

/** The menu of a right click on a link. Null draws a line. */
export function LinkMenu({ at, items, onClose }: { at: Point; items: readonly (LinkMenuItem | null)[]; onClose: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = menu.current!, before = document.activeElement;
    element.showPopover?.();
    element.style.left = `${Math.max(4, Math.min(at.x, innerWidth - element.offsetWidth - 4))}px`;
    element.style.top = `${Math.max(4, Math.min(at.y, innerHeight - element.offsetHeight - 4))}px`;
    element.querySelector("button")!.focus();
    return () => {
      if (!document.activeElement || document.activeElement === document.body) (before as HTMLElement | null)?.focus?.();
    };
  }, [at]);
  const move = (step: number) => {
    const buttons = [...menu.current!.querySelectorAll("button")];
    const now = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[now < 0 ? 0 : (now + step + buttons.length) % buttons.length]!.focus();
  };
  return createPortal(<div ref={menu} role="menu" aria-label="Link" className="link-menu" popover="manual" tabIndex={-1}
    onContextMenu={event => event.preventDefault()}
    // A click elsewhere, also one inside a web page, takes the focus away.
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onClose(); }}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === "ArrowDown") move(1);
      else if (event.key === "ArrowUp") move(-1);
      else if (event.key === "Escape") onClose();
      else if (event.key === "Tab") return onClose();
      else return;
      event.preventDefault();
    }}>
    {items.map((item, index) => {
      if (!item) return <hr key={index} />;
      const { icon, label, hint, run, ...paths } = item;
      return <button key={label} type="button" role="menuitem" {...paths}
        onPointerEnter={event => event.currentTarget.focus()} onClick={() => { onClose(); run?.(); }}>
        {icon}<span>{label}</span>{hint && <kbd>{hint}</kbd>}
      </button>;
    })}
  </div>, document.body);
}

export const OUTSIDE_HINT = "⌘ click";

export function WebLinkMenu({ href, at, onClose }: { href: string; at: Point; onClose: () => void }) {
  const openTab = useContext(WebPanelContext);
  return <LinkMenu at={at} onClose={onClose} items={[
    ...(openTab ? [{ icon: ICONS.beside, label: "Open in Gomsoon", run: () => openTab(href) }] : []),
    { icon: ICONS.outside, label: "Open in default browser", hint: OUTSIDE_HINT, run: () => openOutside(href) },
    null,
    { icon: ICONS.copy, label: "Copy link", run: () => copyText(href) },
  ]} />;
}

/** A web link in a message. */
export function WebLink({ href, children }: { href: string; children: ReactNode }) {
  const openTab = useContext(WebPanelContext);
  // A reply that is still being written may change its link under an open menu.
  const [menu, setMenu] = useState<(Point & { href: string }) | null>(null);
  const hasMenu = webTabs() && isWebAddress(href);
  const follow = (event: MouseEvent) => {
    // Any other click goes the usual way, which ends in the default browser.
    if (!openTab || !isWebAddress(href) || !linksInApp() || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openTab(href);
  };
  return <>
    <a href={href} target="_blank" rel="noopener noreferrer" className="ws-link" onClick={follow}
      onContextMenu={hasMenu ? event => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY, href }); } : undefined}>
      {children}
    </a>
    {menu && <WebLinkMenu href={menu.href} at={menu} onClose={() => setMenu(null)} />}
  </>;
}
