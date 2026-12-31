import { Capacitor } from "@capacitor/core";
import { useEffect, useRef, useState } from "react";

const POLICY = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'";
const OUTSIDE = /^(https?:\/\/|mailto:)/i;

function hostOf(href: string) {
  try { return new URL(href).hostname; } catch { return ""; }
}

/**
 * Runs before the page's own scripts, inside its sandbox. It reports only what the user clicked:
 * scripts cannot make a trusted event, and the token is gone from the document before they start.
 */
function guard(token: string) {
  return `<script>(() => {
  const token = ${JSON.stringify(token)}, app = parent, send = app.postMessage.bind(app), later = setTimeout.bind(null);
  document.currentScript.remove();
  const xlink = "http://www.w3.org/1999/xlink";
  addEventListener("click", event => {
    if (!event.isTrusted) return;
    const link = event.composedPath().find(node => node instanceof Element && /^(a|area)$/i.test(node.localName) &&
      (node.hasAttribute("href") || node.hasAttributeNS(xlink, "href")));
    if (!link) return;
    const href = (link.getAttribute("href") ?? link.getAttributeNS(xlink, "href")).trim();
    // The sandbox drops new windows, so the frame stays put while the page's own handlers run.
    const target = link.getAttribute("target");
    link.setAttribute("target", "_blank");
    later(() => {
      if (target === null) link.removeAttribute("target"); else link.setAttribute("target", target);
      if (event.defaultPrevented) return;
      if (href[0] !== "#") return send({ token, href }, "*");
      let id = href.slice(1);
      try { id = decodeURIComponent(id); } catch {}
      const part = document.getElementById(id) ?? document.getElementsByName(id)[0];
      if (part) part.scrollIntoView(); else if (!id || id.toLowerCase() === "top") scrollTo(0, 0);
    });
  }, true);
})();</script>`;
}

/** An HTML file from a reply. It stays isolated: no network, no access to the app, no windows. */
export function ReplyPage({ html, name }: { html: string; name: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  // crypto.randomUUID is missing on plain-HTTP pages; getRandomValues is not.
  const [token] = useState(() => Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(36)).join("-"));
  useEffect(() => {
    const listen = ({ data, source }: MessageEvent) => {
      if (!source || source !== frame.current?.contentWindow || data?.token !== token) return;
      if (typeof data.href !== "string" || !OUTSIDE.test(data.href)) return;
      // Android loads an address on the app's own host inside the app.
      if (Capacitor.isNativePlatform() && hostOf(data.href) === location.hostname) return;
      window.open(data.href, "_blank", "noopener,noreferrer");
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, [token]);
  return <iframe ref={frame} title={name} sandbox="allow-scripts" referrerPolicy="no-referrer"
    srcDoc={`<!doctype html><meta http-equiv="Content-Security-Policy" content="${POLICY}">${guard(token)}${html}`} />;
}
