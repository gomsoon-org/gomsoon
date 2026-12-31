/**
 * Web pages in the app's side panel. Each is a stranger: it has its own storage and no bridge to
 * the app, and it opens something else only right after the user pressed a button or a key in it.
 */
import type { Session, WebContents } from "electron";
import { openOutside } from "./external-links.js";

export const WEB_PARTITION = "persist:web-tabs";
const PRESS_MS = 5_000;
const isWeb = (url: unknown): url is string => typeof url === "string" && /^https?:\/\//i.test(url);

export function prepareWebSession(session: Session): void {
  const granted = (permission: string) => permission === "clipboard-sanitized-write";
  session.setPermissionRequestHandler((_contents, permission, done) => done(granted(permission)));
  session.setPermissionCheckHandler((_contents, permission) => granted(permission));
  // Sites need not know which app this is, and some turn an unknown browser away.
  session.setUserAgent(session.getUserAgent().replace(/\S+\/\S+ (?=Chrome\/)/, "").replace(/ Electron\/\S+/, ""));
}

/** Lets the app's page show web pages in `<webview>` tags, and only those. */
export function serveWebTabs(app: WebContents, openExternal: (url: string) => Promise<void>): void {
  app.on("will-attach-webview", (event, preferences, params) => {
    if (params["partition"] !== WEB_PARTITION || !isWeb(params["src"])) return event.preventDefault();
    delete preferences.preload;
    Object.assign(preferences, {
      nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
    });
  });
  app.on("did-attach-webview", (_event, page) => {
    let pressed = -Infinity;
    /** Each press opens one thing at most. */
    const byHand = () => {
      const recent = Date.now() - pressed < PRESS_MS;
      pressed = -Infinity;
      return recent;
    };
    // Unlike "input-event", this one also hears presses in frames from other sites.
    page.on("before-mouse-event", (_event, mouse) => {
      if (mouse.type === "mouseDown") pressed = Date.now();
    });
    page.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      pressed = Date.now();
      // The app's menu would reload the whole app.
      if (input.meta && !input.alt && !input.control && input.key.toLowerCase() === "r") {
        event.preventDefault();
        page.reload();
      }
    });
    page.setWindowOpenHandler(({ url, disposition }) => {
      if (!byHand()) return { action: "deny" };
      // A Command-click asks for a background tab.
      if (!isWeb(url) || disposition === "background-tab") return openOutside({ url }, openExternal);
      app.send("gomsoon:open-web-tab", url);
      return { action: "deny" };
    });
    page.on("will-navigate", (event) => {
      if (!/^mailto:/i.test(event.url)) return;
      event.preventDefault();
      if (byHand()) openOutside({ url: event.url }, openExternal);
    });
  });
}
