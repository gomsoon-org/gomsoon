/** Where plugins appear in the app. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AttachmentChoice, AttachmentSource, PluginToolCallView } from "@gomsoon/plugin-sdk/app";
import type { ChatToolCall } from "@gomsoon/protocol";
import { actOnPlugin } from "../../api.js";
import { MenuIcon } from "../../sidebar/SidebarIcons.js";
import { Dialog } from "../Dialog.js";
import { sourceText } from "../format.js";
import "../plugins.css";
import { pluginRuntime, usePlugins } from "./instance.js";
import { choicesFrom, createAnswerGuard } from "./runtime.js";
import { IsolatedPluginFrame, type SurfaceInvoker } from "./sandbox-host.js";
import { usePressGuard } from "./press.js";
import { ui } from "./ui.js";
import "./app.css";

const { Button, Notice } = ui;

export interface ScreenRef {
  pluginId: string;
  screenId: string;
}

export const PluginIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <path d="M9 2v6M15 2v6M6 8h12v5a6 6 0 0 1-12 0zM12 19v3" strokeLinecap="round" />
  </svg>
);

export function PluginSidebarItems(props: { active: ScreenRef | null; onOpen: (screen: ScreenRef) => void }) {
  const { loaded } = usePlugins();
  return (
    <>
      {loaded.flatMap((plugin) =>
        plugin.screens
          .filter((screen) => screen.sidebar !== false)
          .map((screen) => (
            <button
              key={`${plugin.id}/${screen.id}`}
              type="button"
              className="sb-destination"
              aria-current={
                props.active?.pluginId === plugin.id && props.active.screenId === screen.id ? "page" : undefined
              }
              onClick={() => props.onOpen({ pluginId: plugin.id, screenId: screen.id })}
            >
              <PluginIcon />
              <span>{screen.title}</span>
            </button>
          )),
      )}
    </>
  );
}

export function PluginScreen(
  props: ScreenRef & {
    onBack: () => void;
    onSettings: (pluginId: string) => void;
    /** Set while the sidebar is hidden on a wide screen; a narrow one has its own bar. */
    onShowSidebar?: (() => void) | undefined;
  },
) {
  const { loaded, catalog, blocked, errors, epoch } = usePlugins();
  const [turn, setTurn] = useState(0);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const registerInvoker = useCallback(
    (invoker: SurfaceInvoker | null) => pluginRuntime.registerScreenInvoker(props.pluginId, props.screenId, invoker),
    [props.pluginId, props.screenId],
  );
  const subscribeEvents = useCallback(
    (listener: (name: string, payload: unknown) => void) => pluginRuntime.subscribePluginEvents(props.pluginId, listener),
    [props.pluginId],
  );
  // The daemon's half failed, so it is the daemon that has to start it again.
  const tryAgain = async () => {
    setReloadError(null);
    if (catalog.find((entry) => entry.id === props.pluginId)?.status !== "failed") {
      return pluginRuntime.retry(props.pluginId);
    }
    try {
      await actOnPlugin(props.pluginId, "reload");
    } catch (error) {
      setReloadError(error instanceof Error ? error.message : String(error));
    }
  };
  const plugin = loaded.find((entry) => entry.id === props.pluginId);
  const screen = plugin?.screens.find((entry) => entry.id === props.screenId);
  const summary = catalog.find((entry) => entry.id === props.pluginId);
  // The names stay while the screen says why there is nothing on it.
  const known = useRef({ key: "", name: props.pluginId, title: "Plugin" });
  const key = `${props.pluginId}/${props.screenId}`;
  if (known.current.key !== key) known.current = { key, name: summary?.name ?? props.pluginId, title: "Plugin" };
  if (summary) known.current.name = summary.name;
  if (screen) known.current.title = screen.title;
  const { name, title } = known.current;
  const settings = <Button onPress={() => props.onSettings(props.pluginId)}>Plugin settings</Button>;

  let body;
  if (plugin && screen) {
    body = (
      <IsolatedPluginFrame
        key={`${key}/${plugin.hash}/${turn}`}
        pluginId={plugin.id}
        pluginName={name}
        code={plugin.code}
        surface={{ kind: "screen", id: screen.id }}
        epoch={epoch}
        request={(reqName, input) => pluginRuntime.request(plugin.id, reqName, input)}
        onAction={(action) => pluginRuntime.handleAction(plugin.id, action)}
        subscribeEvents={subscribeEvents}
        onRegisterInvoker={registerInvoker}
        fallback={(error, reload) => (
          <Notice error title={`${name} could not show this screen`}>
            <p className="pl-failure">{error}</p>
            <ui.Stack row>
              <Button variant="primary" onPress={reload}>
                Reload
              </Button>
              {settings}
            </ui.Stack>
          </Notice>
        )}
      />
    );
  } else if (!summary) {
    body = (
      <Notice title={`${name} was removed`}>
        <Button variant="primary" onPress={props.onBack}>
          Back to the chat
        </Button>
      </Notice>
    );
  } else if (summary.status === "disabled" || summary.status === "off") {
    body = (
      <Notice title={`${name} is turned off`}>
        <p className="pl-text muted">Turn it on in Settings → Plugins to use this screen again.</p>
        <ui.Stack row>
          <Button variant="primary" onPress={props.onBack}>
            Back to the chat
          </Button>
          {settings}
        </ui.Stack>
      </Notice>
    );
  } else if (blocked[props.pluginId]) {
    body = (
      <Notice
        title={
          blocked[props.pluginId] === "froze"
            ? `${name} was not run on this device`
            : `${name} is not allowed to run on this device`
        }
      >
        {blocked[props.pluginId] === "froze" && (
          <p className="pl-text muted">Twice in a row, the app stopped responding while this plugin started.</p>
        )}
        <Button variant="primary" onPress={() => pluginRuntime.answer(props.pluginId, true)}>
          Allow on this device
        </Button>
      </Notice>
    );
  } else if (summary.status === "failed" || errors[props.pluginId]) {
    body = (
      <Notice error title={`${name} could not show this screen`}>
        <p className="pl-failure">{reloadError ?? errors[props.pluginId] ?? summary.error}</p>
        <ui.Stack row>
          <Button variant="primary" onPress={tryAgain}>
            Try again
          </Button>
          {settings}
        </ui.Stack>
      </Notice>
    );
  } else if (plugin) {
    body = <Notice title={`${name} no longer has this screen`}>{settings}</Notice>;
  } else {
    body = <Notice title={`Loading ${name}…`} />;
  }

  return (
    <div className="pl-screen">
      <header className="pl-screen-head">
        {props.onShowSidebar && (
          <button type="button" className="sb-icon-btn pl-show-sidebar" aria-label="Show sidebar" onClick={props.onShowSidebar}>
            <MenuIcon size={17} />
          </button>
        )}
        <PluginIcon />
        <h1>{title}</h1>
        <span className="pl-pill">{name}</span>
        {plugin && screen && (
          <button type="button" className="ws-btn" onClick={() => setTurn((n) => n + 1)}>
            Refresh
          </button>
        )}
      </header>
      <div className="pl-screen-body">{body}</div>
    </div>
  );
}

/** What plugins show at the end of a chat. */
export function PluginCards({ agentId, onGrow }: { agentId: string; onGrow: () => void }) {
  const { loaded, epoch } = usePlugins();
  const box = useRef<HTMLDivElement>(null);
  const [pointerGuarded, setPointerGuarded] = useState(false);
  const guardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shieldCards = useCallback(() => {
    setPointerGuarded(true);
    if (guardTimer.current !== null) clearTimeout(guardTimer.current);
    guardTimer.current = setTimeout(() => {
      guardTimer.current = null;
      setPointerGuarded(false);
    }, 500);
  }, []);
  useEffect(() => {
    const onHostClick = (event: MouseEvent) => {
      if (event.detail === 0) return;
      shieldCards();
    };
    window.addEventListener("click", onHostClick, true);
    return () => {
      window.removeEventListener("click", onHostClick, true);
      if (guardTimer.current !== null) clearTimeout(guardTimer.current);
    };
  }, [shieldCards]);
  // A card grows after the chat is drawn. Only the cards are watched: what the reader opens higher
  // up must not pull them down to the end.
  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(() => {
      shieldCards();
      onGrow();
    });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [onGrow, shieldCards]);
  usePressGuard(box);
  return (
    <div
      className="pl-cards"
      ref={box}
      aria-live="polite"
      style={pointerGuarded ? { pointerEvents: "none" } : undefined}
    >
      {loaded.flatMap((plugin) =>
        Array.from({ length: plugin.cardsCount }, (_, index) => (
          <IsolatedPluginFrame
            key={`${plugin.id}/${plugin.hash}/${index}/${agentId}`}
            pluginId={plugin.id}
            pluginName={plugin.name}
            code={plugin.code}
            surface={{ kind: "card", index, agentId }}
            epoch={epoch}
            request={(reqName, input) => pluginRuntime.request(plugin.id, reqName, input)}
            onAction={(action) => pluginRuntime.handleAction(plugin.id, action)}
            subscribeEvents={(listener) => pluginRuntime.subscribePluginEvents(plugin.id, listener)}
            onResize={() => {
              shieldCards();
              onGrow();
            }}
          />
        )),
      )}
    </div>
  );
}

export function PluginControls({ agentId }: { agentId: string }) {
  const { loaded, epoch } = usePlugins();
  return (
    <div className="pl-controls">
      {loaded.flatMap((plugin) =>
        Array.from({ length: plugin.controlsCount }, (_, index) => (
          <IsolatedPluginFrame
            key={`${plugin.id}/${plugin.hash}/${index}/${agentId}`}
            pluginId={plugin.id}
            pluginName={plugin.name}
            code={plugin.code}
            surface={{ kind: "control", index, agentId }}
            epoch={epoch}
            request={(reqName, input) => pluginRuntime.request(plugin.id, reqName, input)}
            onAction={(action) => pluginRuntime.handleAction(plugin.id, action)}
            subscribeEvents={(listener) => pluginRuntime.subscribePluginEvents(plugin.id, listener)}
          />
        )),
      )}
    </div>
  );
}

export interface SourceRef {
  key: string;
  pluginName: string;
  source: AttachmentSource;
}

export function usePluginSources(): SourceRef[] {
  const { loaded } = usePlugins();
  return loaded.flatMap((plugin) =>
    plugin.sources.map((source) => ({ key: `${plugin.id}/${source.id}`, pluginName: plugin.name, source })),
  );
}

/** Picks one thing from a plugin and hands it over as a file, to be attached like any other. */
export function PluginSourceDialog(props: {
  picking: SourceRef;
  onPick: (file: File) => void;
  onClose: () => void;
}) {
  const { pluginName, source } = props.picking;
  const [query, setQuery] = useState("");
  const [choices, setChoices] = useState<AttachmentChoice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const still = useRef(true);
  const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

  useEffect(() => {
    still.current = true;
    return () => {
      still.current = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    setError(null);
    Promise.resolve()
      .then(() => source.search(query))
      .then(choicesFrom)
      .then(
        (found) => live && setChoices(found),
        (cause: unknown) => live && setError(message(cause)),
      );
    return () => {
      live = false;
    };
  }, [source, query]);

  const pick = async (id: string) => {
    setReading(true);
    setError(null);
    try {
      const { name, text } = await source.read(id);
      if (typeof text !== "string" || typeof name !== "string" || !name.trim()) {
        throw new Error("The plugin gave no text to attach");
      }
      // A dialog the user has closed attaches nothing.
      if (!still.current) return;
      props.onPick(new File([text], name.replace(/[/\\]/g, "-"), { type: "text/markdown" }));
      props.onClose();
    } catch (cause) {
      if (still.current) setError(message(cause));
    } finally {
      if (still.current) setReading(false);
    }
  };

  let status = "";
  if (reading) status = "Attaching…";
  else if (!error) {
    if (choices === null) status = "Loading…";
    else status = choices.length === 0 ? "Nothing found." : `${choices.length} found`;
  }

  return (
    <Dialog labelledBy="pl-source-title" onClose={props.onClose}>
      <div className="gm-dialog-card plg-card" aria-busy={reading}>
        <h2 id="pl-source-title" className="pl-heading">
          {source.title}
        </h2>
        <p className="pl-text muted small">From the plugin {pluginName}</p>
        <ui.TextField label="Search" hideLabel placeholder="Search" value={query} onChange={setQuery} />
        {error && (
          <p className="pl-failure" role="alert">
            {pluginName}: {error}
          </p>
        )}
        {/* Always there, so that a change in it is read out. The count is for that only. */}
        <p className={!reading && choices?.length ? "pl-hidden" : "pl-text muted"} role="status">
          {status}
        </p>
        {choices && choices.length > 0 && (
          <ui.List label={source.title} items={choices} onSelect={(id) => void (reading || pick(id))} />
        )}
        <button type="button" className="ws-btn" onClick={props.onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  );
}

const guard = createAnswerGuard();

/** Asks, one plugin at a time, whether its code may run on this device. */
export function PluginConsent() {
  const { asking, catalog } = usePlugins();
  const next = asking[0];
  const question = next ? `${next.id}/${next.install}` : null;
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (question) guard.shown();
  }, [question]);
  // The question is read first, and a press of Enter meant for something else answers nothing.
  useEffect(() => {
    if (question) heading.current?.focus();
  }, [question]);
  if (!next) return null;
  const plugin = catalog.find((entry) => entry.id === next.id);
  const answer = (allow: boolean) => {
    if (guard.tap()) void pluginRuntime.answer(next.id, allow, next.install);
  };
  return (
    <Dialog key={question} labelledBy="pl-consent-title" describedBy="pl-consent-text" onClose={() => answer(false)}>
      <div className="gm-dialog-card plg-card">
        <h2 ref={heading} tabIndex={-1} id="pl-consent-title" className="pl-heading">
          Run {next.name} in this app?
        </h2>
        {plugin && <p className="pl-text muted small">From {sourceText(plugin)}</p>}
        <p id="pl-consent-text" className="pl-text">
          The plugin adds UI panels to Gomsoon inside a sandboxed frame and communicates with its daemon
          process through an allowlisted RPC bridge. Allow only plugins you trust.
        </p>
        <div className="plg-actions">
          <button type="button" className="ws-btn" onClick={() => answer(false)}>
            Don't allow
          </button>
          <button type="button" className="ws-btn primary" onClick={() => answer(true)}>
            Allow
          </button>
        </div>
      </div>
    </Dialog>
  );
}

export function PluginToasts() {
  const { toasts } = usePlugins();
  return (
    <div className="pl-toasts" role="status">
      {toasts.map((toast) => (
        <p key={toast.id} className="pl-toast">
          {toast.text}
        </p>
      ))}
    </div>
  );
}

/** A plugin's own settings, inside Settings → Plugins. */
export function PluginSettingsScreen({ pluginId, onBack }: { pluginId: string; onBack: () => void }) {
  const { loaded, epoch } = usePlugins();
  const plugin = loaded.find((entry) => entry.id === pluginId);
  if (!plugin) return null;
  return (
    <div className="gm-setting-stack">
      {/* Focused so that the keyboard stays with what was opened. */}
      <button type="button" className="ws-btn plg-back" onClick={onBack} autoFocus>
        ← All plugins
      </button>
      <h2 className="pl-heading">{plugin.name} settings</h2>
      {Array.from({ length: plugin.settingsCount }, (_, index) => (
        <IsolatedPluginFrame
          key={`${plugin.hash}/${index}`}
          pluginId={plugin.id}
          pluginName={plugin.name}
          code={plugin.code}
          surface={{ kind: "settings", index }}
          epoch={epoch}
          request={(reqName, input) => pluginRuntime.request(plugin.id, reqName, input)}
          onAction={(action) => pluginRuntime.handleAction(plugin.id, action)}
          subscribeEvents={(listener) => pluginRuntime.subscribePluginEvents(plugin.id, listener)}
        />
      ))}
    </div>
  );
}

export interface PluginWorkbenchTabRef {
  key: string;
  pluginId: string;
  pluginName: string;
  tabId: string;
  title: string;
}

export function usePluginWorkbenchTabs(): PluginWorkbenchTabRef[] {
  const { loaded } = usePlugins();
  return loaded.flatMap((plugin) =>
    plugin.workbenchTabs.map((tab) => ({
      key: `plugin:${plugin.id}:${tab.id}`,
      pluginId: plugin.id,
      pluginName: plugin.name,
      tabId: tab.id,
      title: tab.title,
    })),
  );
}

/** Isolated right workbench dock tab contributed by a plugin. */
export function PluginWorkbenchTabPane({
  tab,
  agentId,
  workspaceId,
  hideHeader = false,
  onClose,
}: {
  tab: PluginWorkbenchTabRef;
  agentId: string;
  workspaceId: string;
  hideHeader?: boolean;
  onClose?: () => void;
}) {
  const { loaded, epoch } = usePlugins();
  const plugin = loaded.find((entry) => entry.id === tab.pluginId);
  const subscribeEvents = useCallback(
    (listener: (name: string, payload: unknown) => void) => pluginRuntime.subscribePluginEvents(tab.pluginId, listener),
    [tab.pluginId],
  );
  if (!plugin) return null;
  return (
    <aside className="pl-workbench-pane" aria-label={`${tab.title} (${tab.pluginName})`}>
      {!hideHeader && (
        <header className="pl-workbench-head">
          <div className="pl-workbench-title">
            <PluginIcon />
            <strong>{tab.title}</strong>
            <span className="pl-pill">{tab.pluginName}</span>
          </div>
          {onClose && (
            <button type="button" className="ws-btn" aria-label={`Close ${tab.title}`} onClick={onClose}>
              ✕
            </button>
          )}
        </header>
      )}
      <div className="pl-workbench-body">
        <IsolatedPluginFrame
          key={`${plugin.id}/${plugin.hash}/${tab.tabId}/${agentId}/${workspaceId}`}
          pluginId={plugin.id}
          pluginName={plugin.name}
          code={plugin.code}
          surface={{ kind: "workbenchTab", id: tab.tabId, agentId, workspaceId }}
          epoch={epoch}
          request={(reqName, input) => pluginRuntime.request(plugin.id, reqName, input)}
          onAction={(action) => pluginRuntime.handleAction(plugin.id, action)}
          subscribeEvents={subscribeEvents}
        />
      </div>
    </aside>
  );
}

/** Collapsible floating overlay widgets anchored at the bottom-right of the chat pane. */
export function PluginOverlays({
  agentId,
  workspaceId,
  forceCollapsed = false,
}: {
  agentId: string;
  workspaceId: string;
  forceCollapsed?: boolean;
}) {
  const { loaded, epoch } = usePlugins();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const items = loaded.flatMap((plugin) =>
    plugin.overlays.map((overlay) => ({
      key: `${plugin.id}/${overlay.id}`,
      plugin,
      overlay,
    })),
  );
  if (!items.length) return null;
  return (
    <div className="pl-overlays" aria-label="Plugin overlays">
      {items.map(({ key, plugin, overlay }) => {
        const isOpen = !forceCollapsed && (expanded[key] ?? overlay.defaultCollapsed === false);
        const toggle = () => {
          if (forceCollapsed) return;
          setExpanded((prev) => ({ ...prev, [key]: !isOpen }));
        };
        return (
          <div key={key} className={`pl-overlay-item${isOpen ? " is-open" : ""}`}>
            {isOpen ? (
              <section className="pl-overlay-card" aria-label={`${overlay.title} (${plugin.name})`}>
                <header className="pl-overlay-head">
                  <span className="pl-overlay-title" title={`${overlay.title} — ${plugin.name}`}>
                    <span className="pl-overlay-dot" aria-hidden="true" />
                    <strong className="pl-overlay-title-text">{overlay.title}</strong>
                    <span className="pl-overlay-plugin-name">{plugin.name}</span>
                  </span>
                  <button type="button" className="pl-overlay-toggle" onClick={toggle} aria-expanded="true">
                    Collapse ▾
                  </button>
                </header>
                <div className="pl-overlay-body">
                  <IsolatedPluginFrame
                    key={`${plugin.id}/${plugin.hash}/${overlay.id}/${agentId}/${workspaceId}`}
                    pluginId={plugin.id}
                    pluginName={plugin.name}
                    code={plugin.code}
                    surface={{ kind: "overlay", id: overlay.id, agentId, workspaceId }}
                    epoch={epoch}
                    request={(reqName, input) => pluginRuntime.request(plugin.id, reqName, input)}
                    onAction={(action) => pluginRuntime.handleAction(plugin.id, action)}
                    subscribeEvents={(listener) => pluginRuntime.subscribePluginEvents(plugin.id, listener)}
                  />
                </div>
              </section>
            ) : (
              <button
                type="button"
                className="pl-overlay-pill"
                onClick={toggle}
                aria-expanded="false"
                title={`${overlay.title} (${plugin.name})`}
              >
                <span className="pl-overlay-dot" aria-hidden="true" />
                <span className="pl-overlay-title-text">{overlay.title}</span>
                <span className="pl-overlay-plugin-name">{plugin.name}</span>
                <span aria-hidden="true">▲</span>
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Finds a matching custom tool card renderer for a tool call, if any loaded plugin registered one. */
export function usePluginToolRenderer(call: Pick<ChatToolCall, "name" | "mcpTool" | "mcpServer">) {
  const { loaded } = usePlugins();
  const toolName = call.name;
  const bare = call.mcpTool || toolName.replace(/^mcp__[^_]+__/, "").replace(/^MCP Tool\s+/i, "");
  const qualified = call.mcpServer && call.mcpTool ? `mcp__${call.mcpServer}__${call.mcpTool}` : null;
  for (const plugin of loaded) {
    for (const renderer of plugin.toolRenderers) {
      if (
        renderer.toolNames.includes(toolName) ||
        renderer.toolNames.includes(bare) ||
        (qualified !== null && renderer.toolNames.includes(qualified)) ||
        renderer.toolNames.includes("*") ||
        renderer.toolNames.some((n) => toolName.endsWith(`__${n}`))
      ) {
        return { plugin, renderer };
      }
    }
  }
  return null;
}

/** Custom isolated tool card renderer with left accent bar and raw tool fallback toggle. */
export function PluginToolCard({
  agentId,
  call,
  fallback,
  rawFallback,
}: {
  agentId: string;
  call: ChatToolCall;
  fallback: React.ReactNode;
  rawFallback?: React.ReactNode;
}) {
  const { epoch } = usePlugins();
  const match = usePluginToolRenderer(call);
  const [showRaw, setShowRaw] = useState(false);
  const [frameFailed, setFrameFailed] = useState(false);
  const [frameReady, setFrameReady] = useState(false);
  useEffect(() => {
    setFrameFailed(false);
    setFrameReady(false);
  }, [match?.plugin.id, match?.plugin.hash, call.id]);

  if (!match || frameFailed) {
    return <>{fallback}</>;
  }
  if (showRaw) {
    return (
      <div className="pl-tool-card-wrap">
        {rawFallback ?? fallback}
        <button type="button" className="pl-tool-raw-toggle" onClick={() => setShowRaw(false)}>
          Show plugin card ({match.plugin.name})
        </button>
      </div>
    );
  }
  const { plugin, renderer } = match;
  const toolView: PluginToolCallView = {
    id: call.id,
    name: call.mcpTool || call.name,
    ...(call.kind ? { kind: call.kind } : {}),
    status: call.status,
    summary: call.pluginDisplay?.summary ?? call.summary,
    ...(call.input !== undefined ? { input: call.input } : {}),
    ...(call.output !== undefined ? { output: call.output } : {}),
    ...(call.pluginDisplay?.title ? { title: call.pluginDisplay.title } : {}),
    ...(call.pluginDisplay?.badge ? { badge: call.pluginDisplay.badge } : {}),
  };
  return (
    <div className="pl-tool-card-accent">
      {!frameReady && fallback}
      <IsolatedPluginFrame
        key={`${plugin.id}/${plugin.hash}/${renderer.id}/${call.id}`}
        pluginId={plugin.id}
        pluginName={plugin.name}
        code={plugin.code}
        surface={{ kind: "toolCard", id: renderer.id, agentId, toolCall: toolView }}
        epoch={epoch}
        request={(reqName, input) => pluginRuntime.request(plugin.id, reqName, input)}
        onAction={(action) => pluginRuntime.handleAction(plugin.id, action)}
        subscribeEvents={(listener) => pluginRuntime.subscribePluginEvents(plugin.id, listener)}
        onReady={() => setFrameReady(true)}
        fallback={() => {
          setTimeout(() => setFrameFailed(true), 0);
          return <>{fallback}</>;
        }}
      />
      <div className="pl-tool-card-foot">
        <span>Rendered by {plugin.name}</span>
        <button type="button" className="pl-tool-raw-toggle" onClick={() => setShowRaw(true)}>
          Show raw tool output
        </button>
      </div>
    </div>
  );
}

/** Compact isolated status badges rendered on each workspace row in the sidebar. */
export function PluginSidebarBadges({
  workspaceId,
  directory,
  name,
}: {
  workspaceId: string;
  directory: string;
  name: string;
}) {
  const { loaded, epoch } = usePlugins();
  const badges = loaded.flatMap((plugin) =>
    plugin.sidebarBadges.map((badge) => ({ plugin, badge })),
  );
  if (!badges.length) return null;
  return (
    <span className="pl-sidebar-badges" onClick={(e) => e.stopPropagation()}>
      {badges.map(({ plugin, badge }) => (
        <IsolatedPluginFrame
          key={`${plugin.id}/${plugin.hash}/${badge.id}/${workspaceId}`}
          pluginId={plugin.id}
          pluginName={plugin.name}
          code={plugin.code}
          surface={{ kind: "sidebarBadge", id: badge.id, workspaceId, directory, name }}
          epoch={epoch}
          request={(reqName, input) => pluginRuntime.request(plugin.id, reqName, input)}
          onAction={(action) => pluginRuntime.handleAction(plugin.id, action)}
          subscribeEvents={(listener) => pluginRuntime.subscribePluginEvents(plugin.id, listener)}
          fallback={() => null}
        />
      ))}
    </span>
  );
}
