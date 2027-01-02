/**
 * Self-contained guest runtime bundled into each sandboxed plugin iframe.
 *
 * Captures the one-time session token from window and deletes it before any plugin code executes,
 * evaluates the plugin bundle in this opaque-origin iframe, renders the requested surface inside
 * a React error boundary, and bridges all host/daemon communication over allowlisted postMessage.
 */
import * as React from "react";
import {
  Component,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import * as jsxRuntime from "react/jsx-runtime";
import type {
  Result,
  Ui,
} from "@gomsoon/plugin-sdk/app";
import { maskSecrets } from "@gomsoon/protocol";
import { parseInlineTokens, parseMarkdownBlocks, sanitizeMarkdownHref } from "../../lib/markdown.js";
import { createPressGuard } from "./press.js";
import { createPluginRegistrar, type PluginRegistry } from "./registration.js";
import { createRefresher } from "./useRequest.js";
import {
  PLUGIN_SANDBOX_CHANNEL,
  type GuestAction,
  type GuestErrorSource,
  type HostToGuestMessage,
  type PluginSurfaceTarget,
  type PluginThemeSnapshot,
} from "./sandbox-protocol.js";

declare global {
  interface Window {
    __GOMSOON_SANDBOX_TOKEN__?: string;
  }
}

const HTTP_URL = /^https?:\/\//i;

function errorText(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return "it failed without saying why";
  }
}

const guestModules: Record<string, unknown> = {
  react: React,
  "react/jsx-runtime": jsxRuntime,
  "react/jsx-dev-runtime": jsxRuntime,
};

function guestRequire(name: string): unknown {
  if (Object.hasOwn(guestModules, name)) return guestModules[name];
  throw new Error(`Gomsoon does not give plugins the module ${name}`);
}

function applyTheme(theme: PluginThemeSnapshot): void {
  const root = document.documentElement;
  const scheme = theme.scheme === "light" ? "light" : "dark";
  root.setAttribute("data-theme", scheme);
  if (theme.narrow) root.setAttribute("data-narrow", "true");
  else root.removeAttribute("data-narrow");
  root.style.colorScheme = scheme;
  for (const [key, value] of Object.entries(theme.tokens)) {
    if (/^--gm-[a-z0-9-]+$/i.test(key) && typeof value === "string") {
      root.style.setProperty(key, value);
    }
  }
}

const ReportContext = createContext<(error: unknown) => void>(() => {});

function useGuestHandler(): (handler: () => unknown) => Promise<void> {
  const report = useContext(ReportContext);
  return useCallback(
    async (handler) => {
      try {
        await handler();
      } catch (error) {
        report(error);
      }
    },
    [report],
  );
}

class GuestBoundary extends Component<
  { onError: (message: string) => void; children: ReactNode },
  { error: string | null }
> {
  state = { error: null as string | null };

  static getDerivedStateFromError(error: unknown) {
    return { error: errorText(error) };
  }

  componentDidCatch(error: unknown) {
    this.props.onError(errorText(error));
  }

  render() {
    if (this.state.error !== null) return null;
    return this.props.children;
  }
}

function createGuestUi(openUrl: (url: string) => void): Ui {
  function GuestMarkdown({ text }: { text: string }) {
    const blocks = parseMarkdownBlocks(text);
    const safeText = (value: string) => maskSecrets(value);
    const renderInline = (raw: string, prefix: string): ReactNode =>
      parseInlineTokens(raw).map((token, idx) => {
        const key = `${prefix}-${idx}`;
        switch (token.kind) {
          case "code":
            return (
              <code key={key} className="ws-inline-code gm-mono">
                {safeText(token.value)}
              </code>
            );
          case "bold":
            return <strong key={key}>{renderInline(token.value, `${key}-b`)}</strong>;
          case "italic":
            return <em key={key}>{renderInline(token.value, `${key}-i`)}</em>;
          case "link": {
            const safe = sanitizeMarkdownHref(token.href);
            if (!safe) return <span key={key}>{safeText(token.label)}</span>;
            return (
              <a
                key={key}
                href={safe}
                onClick={(event) => {
                  event.preventDefault();
                  if (HTTP_URL.test(safe)) openUrl(safe);
                }}
              >
                {safeText(token.label)}
              </a>
            );
          }
          case "local":
            return <code key={key} className="ws-inline-code gm-mono">{safeText(token.label)}</code>;
          default:
            return <span key={key}>{safeText(token.value)}</span>;
        }
      });

    return (
      <div className="pl-markdown">
        {blocks.map((block, idx) => {
          const key = `b-${idx}`;
          switch (block.kind) {
            case "heading": {
              const Tag = `h${Math.min(Math.max(block.level, 1), 6)}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
              return <Tag key={key}>{renderInline(block.text, key)}</Tag>;
            }
            case "paragraph":
              return <p key={key}>{renderInline(block.text, key)}</p>;
            case "list": {
              const ListTag = block.ordered ? "ol" : "ul";
              return (
                <ListTag key={key}>
                  {block.items.map((item, itemIdx) => (
                    <li key={`${key}-${itemIdx}`}>{renderInline(item, `${key}-${itemIdx}`)}</li>
                  ))}
                </ListTag>
              );
            }
            case "task-list":
              return (
                <ul key={key}>
                  {block.items.map((item, itemIdx) => (
                    <li key={`${key}-${itemIdx}`}>
                      <input type="checkbox" checked={item.checked} readOnly /> {renderInline(item.text, `${key}-${itemIdx}`)}
                    </li>
                  ))}
                </ul>
              );
            case "hr":
              return <hr key={key} />;
            case "blockquote":
              return <blockquote key={key}>{renderInline(block.text, key)}</blockquote>;
            case "code":
              return (
                <pre key={key}>
                  <code className="gm-mono">{safeText(block.code)}</code>
                </pre>
              );
            case "table":
              return (
                <table key={key}>
                  <thead>
                    <tr>
                      {block.headers.map((h, hIdx) => (
                        <th key={`${key}-h-${hIdx}`}>{renderInline(h, `${key}-h-${hIdx}`)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={`${key}-r-${rIdx}`}>
                        {row.map((cell, cIdx) => (
                          <td key={`${key}-c-${rIdx}-${cIdx}`}>{renderInline(cell, `${key}-c-${rIdx}-${cIdx}`)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              );
          }
        })}
      </div>
    );
  }

  return {
    Stack({ children, row, gap = 8, wrap, grow, scroll, style }) {
      const layout: CSSProperties = {
        flexDirection: row ? "row" : "column",
        alignItems: row ? "center" : "stretch",
        flexWrap: wrap ? "wrap" : "nowrap",
        gap,
        ...(grow ? { flex: 1 } : {}),
        ...(scroll ? { overflow: "auto" } : {}),
        ...style,
      };
      return (
        <div className={`pl-stack ${row ? "row" : "column"}`} style={layout}>
          {children}
        </div>
      );
    },

    Heading: ({ children }) => <h2 className="pl-heading">{children}</h2>,

    Text: ({ children, muted, small }) => (
      <p className={`pl-text${muted ? " muted" : ""}${small ? " small" : ""}`}>{children}</p>
    ),

    Card: ({ children, label }) => (
      <section className="pl-card" aria-label={label}>
        {children}
      </section>
    ),

    Button: function GuestButton({ children, onPress, variant = "default", disabled }) {
      const run = useGuestHandler();
      const held = useRef(false);
      const [busy, setBusy] = useState(false);
      return (
        <button
          type="button"
          className={`ws-btn pl-btn${variant === "default" ? "" : ` ${variant}`}`}
          aria-disabled={disabled || busy || undefined}
          onClick={() => {
            if (disabled || held.current) return;
            held.current = true;
            setBusy(true);
            void run(onPress).finally(() => {
              held.current = false;
              setBusy(false);
            });
          }}
        >
          {children}
        </button>
      );
    },

    TextField: function GuestTextField({ label, value, onChange, onSubmit, placeholder, hideLabel, autoFocus }) {
      const run = useGuestHandler();
      const id = useId();
      const sending = useRef(false);
      return (
        <div className="pl-field">
          <label htmlFor={id} className={hideLabel ? "pl-hidden" : "pl-label"}>
            {label}
          </label>
          <input
            id={id}
            className="gm-input"
            value={value}
            placeholder={placeholder}
            autoFocus={autoFocus}
            onChange={(event) => {
              const next = event.target.value;
              void run(() => onChange(next));
            }}
            onKeyDown={(event) => {
              if (!onSubmit || event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (event.repeat || sending.current) return;
              sending.current = true;
              const typed = event.currentTarget.value;
              void run(() => onSubmit(typed)).finally(() => (sending.current = false));
            }}
          />
        </div>
      );
    },

    Toggle: function GuestToggle({ label, detail, checked, onChange }) {
      const run = useGuestHandler();
      return (
        <div className="pl-toggle">
          <span>
            <span className="pl-toggle-label">{label}</span>
            {detail && <span className="pl-text muted small">{detail}</span>}
          </span>
          <label className="gm-switch">
            <input
              type="checkbox"
              role="switch"
              aria-label={label}
              checked={checked}
              onChange={(event) => void run(() => onChange(event.target.checked))}
            />
            <span className="gm-switch-track" />
          </label>
        </div>
      );
    },

    Select: function GuestSelect({ label, value, options, onChange, hideLabel }) {
      const run = useGuestHandler();
      const id = useId();
      return (
        <div className="pl-field">
          <label htmlFor={id} className={hideLabel ? "pl-hidden" : "pl-label"}>
            {label}
          </label>
          <select
            id={id}
            className="gm-input pl-select"
            value={value}
            onChange={(event) => {
              const next = event.target.value;
              void run(() => onChange(next));
            }}
          >
            {options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      );
    },

    Chips: function GuestChips({ label, value, options, onChange }) {
      const run = useGuestHandler();
      return (
        <div className="pl-chips" role="group" aria-label={label}>
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              className="pl-chip"
              aria-pressed={option.value === value}
              onClick={() => void run(() => onChange(option.value))}
            >
              {option.label}
            </button>
          ))}
        </div>
      );
    },

    List: function GuestList({ label, items, selected, onSelect }) {
      const run = useGuestHandler();
      return (
        <ul className="pl-list" aria-label={label}>
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className="pl-item"
                aria-current={item.id === selected ? "true" : undefined}
                onClick={() => void run(() => onSelect(item.id))}
              >
                <span>{item.title}</span>
                {item.detail && <span className="pl-text muted small">{item.detail}</span>}
              </button>
            </li>
          ))}
        </ul>
      );
    },

    ListDetail: function GuestListDetail({ list, detail, onBack }) {
      const run = useGuestHandler();
      const open = detail !== null && detail !== undefined && detail !== false;
      const listPane = useRef<HTMLDivElement>(null);
      const back = useRef<HTMLButtonElement>(null);
      const opener = useRef<HTMLElement | null>(null);
      const wasOpen = useRef(open);
      useEffect(() => {
        if (wasOpen.current === open) return;
        wasOpen.current = open;
        const focused = document.activeElement;
        const lost = !focused || focused === document.body;
        if (!open) {
          if (lost) opener.current?.focus();
        } else if (listPane.current?.getClientRects().length === 0 && (lost || listPane.current.contains(focused))) {
          back.current?.focus();
        }
      }, [open]);
      return (
        <div className={`pl-split${open ? " open" : ""}`}>
          <div
            ref={listPane}
            className="pl-split-list"
            onClickCapture={(event) => (opener.current = (event.target as Element).closest("button"))}
          >
            {list}
          </div>
          <div className="pl-split-detail">
            {open && (
              <button ref={back} type="button" className="ws-btn pl-back" onClick={() => void run(onBack)}>
                ← Back
              </button>
            )}
            {detail as ReactNode}
          </div>
        </div>
      );
    },

    Markdown: GuestMarkdown,

    Notice: ({ title, children, error }) => (
      <div className={`pl-notice${error ? " error" : ""}`} role={error ? "alert" : "status"}>
        <p className="pl-notice-title">{title}</p>
        {children}
      </div>
    ),
  };
}

function GuestSurfaceShell(props: {
  pluginName: string;
  onFatalError: (msg: string) => void;
  children: ReactNode;
}) {
  const [failure, setFailure] = useState<string | null>(null);
  const report = useCallback((error: unknown) => {
    setFailure(errorText(error));
  }, []);
  return (
    <ReportContext.Provider value={report}>
      <GuestBoundary onError={props.onFatalError}>{props.children}</GuestBoundary>
      {failure !== null && (
        <p className="pl-failure" role="alert">
          <span>
            {props.pluginName}: {failure}
          </span>
          <button type="button" className="ws-btn" onClick={() => setFailure(null)}>
            Dismiss
          </button>
        </p>
      )}
    </ReportContext.Provider>
  );
}

function bootGuest(): void {
  const token = window.__GOMSOON_SANDBOX_TOKEN__;
  delete window.__GOMSOON_SANDBOX_TOKEN__;
  document.currentScript?.remove();
  if (!token) return;

  const parentWindow = window.parent;
  const postToHost = (payload: Record<string, unknown>) => {
    parentWindow.postMessage({ ...payload, channel: PLUGIN_SANDBOX_CHANNEL, token }, "*");
  };

  let initialized = false;
  let live = true;
  let rpcSeq = 0;
  let epoch = 0;
  let cleanup: (() => void) | null = null;
  let reactRoot: Root | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let stopCardGuard: (() => void) | null = null;
  let registry: PluginRegistry = {
    screens: [],
    settings: [],
    cards: [],
    controls: [],
    sources: [],
    commands: [],
    workbenchTabs: [],
    overlays: [],
    toolRenderers: [],
    sidebarBadges: [],
  };

  const epochListeners = new Set<() => void>();
  const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
  const pendingRpc = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  const sendError = (message: string, source: GuestErrorSource, fatal: boolean) => {
    postToHost({ type: "guest:error", message, source, fatal });
  };

  const sendAction = (action: GuestAction) => {
    if (!live) return;
    postToHost({ type: "guest:action", ...action });
  };

  const requestHost = (name: string, input?: unknown): Promise<unknown> => {
    if (!live) return Promise.reject(new Error("Plugin was turned off"));
    const callId = `rpc-${++rpcSeq}`;
    return new Promise((resolve, reject) => {
      pendingRpc.set(callId, { resolve, reject });
      postToHost({ type: "guest:rpc-request", callId, name, input });
    });
  };

  const subscribeEvent = (name: string, listener: (payload: unknown) => void) => {
    const set = eventListeners.get(name) ?? new Set<(payload: unknown) => void>();
    set.add(listener);
    eventListeners.set(name, set);
    return () => {
      set.delete(listener);
    };
  };

  const useGuestRequest = <Output,>(
    name: string,
    input?: unknown,
    options?: { refreshOn?: string[] },
  ): Result<Output> => {
    const currentEpoch = useSyncExternalStore(
      (listener) => {
        epochListeners.add(listener);
        return () => void epochListeners.delete(listener);
      },
      () => epoch,
    );
    const [turn, setTurn] = useState(0);
    const key = JSON.stringify([name, input ?? null]);
    const [state, setState] = useState<{ key: string; data: unknown; error: string | null; loading: boolean }>({
      key,
      data: undefined,
      error: null,
      loading: true,
    });
    const names = (options?.refreshOn ?? []).join("\n");
    const [refresher] = useState(() => createRefresher(() => setTurn((n) => n + 1)));

    useEffect(() => {
      const stops = names ? names.split("\n").map((event) => subscribeEvent(event, refresher.news)) : [];
      return () => stops.forEach((stop) => stop());
    }, [names]);

    useEffect(() => {
      let mounted = true;
      refresher.started();
      setState((previous) => ({
        key,
        data: previous.key === key ? previous.data : undefined,
        error: null,
        loading: true,
      }));
      requestHost(name, input).then(
        (data) => {
          if (!mounted) return;
          setState({ key, data, error: null, loading: false });
          refresher.answered();
        },
        (error: unknown) => {
          if (!mounted) return;
          setState((previous) => ({
            key,
            data: previous.key === key ? previous.data : undefined,
            error: errorText(error),
            loading: false,
          }));
          refresher.answered();
        },
      );
      return () => {
        mounted = false;
        refresher.dropped();
      };
    }, [key, turn, currentEpoch]);

    return {
      data: (state.key === key ? state.data : undefined) as Output | undefined,
      error: state.key === key ? state.error : null,
      loading: state.key !== key || state.loading,
      reload: () => setTurn((n) => n + 1),
    };
  };

  window.addEventListener("error", (event) => {
    const msg = errorText(event.error ?? event.message);
    if (/ResizeObserver loop/i.test(msg)) return;
    sendError(msg, "runtime", true);
  });

  window.addEventListener("unhandledrejection", (event) => {
    sendError(errorText(event.reason), "runtime", false);
  });

  const isEditableTarget = (target: EventTarget | null): boolean => {
    if (!(target instanceof Element)) return false;
    const tag = target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    return target instanceof HTMLElement && target.isContentEditable;
  };

  window.addEventListener("keydown", (event) => {
    if (!event.isTrusted || event.isComposing || event.defaultPrevented) return;
    const isFunctionKey = /^F([1-9]|1[0-2])$/.test(event.key);
    const isEscape = event.key === "Escape";
    if (!event.metaKey && !event.ctrlKey && !event.altKey && !isFunctionKey && !isEscape) return;
    if (isEscape && isEditableTarget(event.target)) return;
    postToHost({
      type: "guest:key",
      key: {
        key: event.key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        repeat: event.repeat,
      },
    });
  });

  const attachCardPressGuard = (container: HTMLElement): (() => void) => {
    const guard = createPressGuard<Element>();
    const cardOf = (el: Element): Element | null => {
      if (!container.contains(el) || el === container) return null;
      const card = el.closest(".pl-card");
      if (card && container.contains(card)) return card;
      let outer = el;
      while (outer.parentElement && outer.parentElement !== container) outer = outer.parentElement;
      return outer;
    };
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const noteAll = (nodes: NodeList, fn: (card: Element) => void) => {
          for (const node of nodes) {
            if (!(node instanceof Element)) continue;
            if (record.target === container || node.matches(".pl-card")) fn(node);
            node.querySelectorAll(".pl-card").forEach(fn);
          }
        };
        noteAll(record.removedNodes, guard.went);
        noteAll(record.addedNodes, guard.came);
      }
    });
    observer.observe(container, { childList: true, subtree: true });
    const onClick = (event: MouseEvent) => {
      if (event.detail === 0 || !(event.target instanceof Element)) return;
      if (guard.press(event.clientX, event.clientY, cardOf(event.target))) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("click", onClick, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("click", onClick, true);
    };
  };

  let currentPluginName = "";
  const buildSurfaceElement = (surface: PluginSurfaceTarget): ReactNode => {
    if (surface.kind === "screen") {
      const found = registry.screens.find((entry) => entry.id === surface.id);
      if (!found) throw new Error(`Screen "${surface.id}" is not registered`);
      const ScreenComp = found.component;
      return <ScreenComp />;
    } else if (surface.kind === "settings") {
      const SettingsComp = registry.settings[surface.index];
      if (!SettingsComp) throw new Error(`Settings panel #${surface.index} is not registered`);
      return <SettingsComp />;
    } else if (surface.kind === "card") {
      const CardComp = registry.cards[surface.index];
      if (!CardComp) throw new Error(`Card #${surface.index} is not registered`);
      return <CardComp agentId={surface.agentId} />;
    } else if (surface.kind === "control") {
      const ControlComp = registry.controls[surface.index];
      if (!ControlComp) throw new Error(`Control #${surface.index} is not registered`);
      return <ControlComp agentId={surface.agentId} />;
    } else if (surface.kind === "workbenchTab") {
      const found = registry.workbenchTabs.find((entry) => entry.id === surface.id);
      if (!found) throw new Error(`Workbench tab "${surface.id}" is not registered`);
      const TabComp = found.component;
      return <TabComp agentId={surface.agentId} workspaceId={surface.workspaceId} />;
    } else if (surface.kind === "overlay") {
      const found = registry.overlays.find((entry) => entry.id === surface.id);
      if (!found) throw new Error(`Overlay "${surface.id}" is not registered`);
      const OverlayComp = found.component;
      return <OverlayComp agentId={surface.agentId} workspaceId={surface.workspaceId} />;
    } else if (surface.kind === "toolCard") {
      const found = registry.toolRenderers.find((entry) => entry.id === surface.id);
      if (!found) throw new Error(`Tool card renderer "${surface.id}" is not registered`);
      const ToolComp = found.component;
      return <ToolComp agentId={surface.agentId} toolCall={surface.toolCall} />;
    } else if (surface.kind === "sidebarBadge") {
      const found = registry.sidebarBadges.find((entry) => entry.id === surface.id);
      if (!found) throw new Error(`Sidebar badge "${surface.id}" is not registered`);
      const BadgeComp = found.component;
      return (
        <BadgeComp
          workspaceId={surface.workspaceId}
          directory={surface.directory}
          name={surface.name}
        />
      );
    }
    return null;
  };

  const mountSurface = (pluginName: string, surface: PluginSurfaceTarget) => {
    if (surface.kind === "controller") return;
    currentPluginName = pluginName;
    const container = document.getElementById("plugin-root");
    if (!container) return;

    if (surface.kind === "screen" || surface.kind === "workbenchTab") {
      document.body.classList.add("gm-surface-screen");
    } else if (surface.kind === "card" || surface.kind === "toolCard" || surface.kind === "overlay") {
      document.body.classList.add("gm-surface-card");
      stopCardGuard = attachCardPressGuard(container);
    } else if (surface.kind === "control" || surface.kind === "sidebarBadge") {
      document.body.classList.add("gm-surface-control");
    }

    const element = buildSurfaceElement(surface);
    reactRoot = createRoot(container);
    reactRoot.render(
      <GuestSurfaceShell
        pluginName={pluginName}
        onFatalError={(msg) => sendError(msg, "render", true)}
      >
        {element}
      </GuestSurfaceShell>,
    );

    if (surface.kind !== "screen" && surface.kind !== "workbenchTab" && typeof ResizeObserver !== "undefined") {
      const emitSize = () => {
        const rect = container.getBoundingClientRect();
        const height = Math.ceil(Math.max(rect.height, container.scrollHeight));
        const width = Math.ceil(Math.max(rect.width, container.scrollWidth));
        postToHost({ type: "guest:resize", height, width });
      };
      resizeObserver = new ResizeObserver(emitSize);
      resizeObserver.observe(container);
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(emitSize);
      else setTimeout(emitSize, 0);
    }
  };

  const handleInit = (msg: Extract<HostToGuestMessage, { type: "host:init" }>) => {
    if (initialized) return;
    initialized = true;
    epoch = msg.epoch;
    applyTheme(msg.theme);

    const openUrl = (url: string) => {
      if (!HTTP_URL.test(url)) throw new Error("Only http and https addresses can be opened");
      sendAction({ action: "openUrl", url });
    };

    const isController = msg.surface.kind === "controller";
    let inEntry = true;
    let suppressActionsDepth = 0;

    const guardedAction = (action: GuestAction) => {
      if (!isController && (inEntry || suppressActionsDepth > 0)) return;
      sendAction(action);
    };

    const registrar = createPluginRegistrar({
      pluginId: msg.pluginId,
      pluginName: msg.pluginName,
      ui: createGuestUi(openUrl),
      isLive: () => live,
      request: requestHost,
      subscribe: (name, listener) => {
        if (!isController && inEntry) {
          return subscribeEvent(name, (payload) => {
            suppressActionsDepth += 1;
            try {
              listener(payload);
            } finally {
              suppressActionsDepth -= 1;
            }
          });
        }
        return subscribeEvent(name, listener);
      },
      useRequest: useGuestRequest,
      onAction: guardedAction,
    });
    registry = registrar.registry;

    try {
      const mod = { exports: {} as { default?: unknown } };
      new Function("require", "module", "exports", msg.code)(guestRequire, mod, mod.exports);
      const entry = mod.exports.default;
      if (typeof entry !== "function") throw new Error("app.tsx must export a function by default");
      const maybeCleanup: unknown = entry(registrar.app);
      cleanup = typeof maybeCleanup === "function" ? (maybeCleanup as () => void) : null;
      inEntry = false;
      registrar.close();

      mountSurface(msg.pluginName, msg.surface);
      postToHost({ type: "guest:ready", manifest: registrar.manifest() });
    } catch (error) {
      inEntry = false;
      registrar.close();
      sendError(errorText(error), "init", true);
    }
  };

  window.addEventListener("message", (event) => {
    if (event.source !== parentWindow) return;
    const data = event.data as HostToGuestMessage | null | undefined;
    if (!data || typeof data !== "object" || data.channel !== PLUGIN_SANDBOX_CHANNEL) return;

    switch (data.type) {
      case "host:init":
        handleInit(data);
        break;
      case "host:theme":
        applyTheme(data.theme);
        break;
      case "host:rpc-response": {
        const entry = pendingRpc.get(data.callId);
        if (!entry) break;
        pendingRpc.delete(data.callId);
        if (data.ok) entry.resolve(data.result);
        else entry.reject(new Error(data.error));
        break;
      }
      case "host:event": {
        for (const listener of eventListeners.get(data.name) ?? []) {
          try {
            listener(data.payload);
          } catch (error) {
            sendError(errorText(error), "runtime", false);
          }
        }
        break;
      }
      case "host:epoch": {
        epoch = data.epoch;
        for (const listener of epochListeners) listener();
        break;
      }
      case "host:surface": {
        if (!reactRoot || data.surface.kind === "controller") break;
        try {
          const element = buildSurfaceElement(data.surface);
          reactRoot.render(
            <GuestSurfaceShell
              pluginName={currentPluginName}
              onFatalError={(msg) => sendError(msg, "render", true)}
            >
              {element}
            </GuestSurfaceShell>,
          );
        } catch (error) {
          sendError(errorText(error), "render", true);
        }
        break;
      }
      case "host:invoke-command": {
        const cmd = registry.commands.find((entry) => entry.id === data.commandId);
        if (!cmd) {
          postToHost({ type: "guest:invoke-response", callId: data.callId, ok: false, error: `Unknown command ${data.commandId}` });
          break;
        }
        Promise.resolve()
          .then(() => cmd.run())
          .then(
            (result) => postToHost({ type: "guest:invoke-response", callId: data.callId, ok: true, result }),
            (error: unknown) =>
              postToHost({ type: "guest:invoke-response", callId: data.callId, ok: false, error: errorText(error) }),
          );
        break;
      }
      case "host:invoke-source": {
        const src = registry.sources.find((entry) => entry.id === data.sourceId);
        if (!src) {
          postToHost({ type: "guest:invoke-response", callId: data.callId, ok: false, error: `Unknown source ${data.sourceId}` });
          break;
        }
        Promise.resolve<unknown>(null)
          .then((): Promise<unknown> => (data.action === "search" ? src.search(data.arg) : src.read(data.arg)))
          .then(
            (result) => postToHost({ type: "guest:invoke-response", callId: data.callId, ok: true, result }),
            (error: unknown) =>
              postToHost({ type: "guest:invoke-response", callId: data.callId, ok: false, error: errorText(error) }),
          );
        break;
      }
      case "host:ping":
        postToHost({ type: "guest:pong", pingId: data.pingId });
        break;
      case "host:dispose":
        stopCardGuard?.();
        stopCardGuard = null;
        resizeObserver?.disconnect();
        resizeObserver = null;
        reactRoot?.unmount();
        reactRoot = null;
        try {
          cleanup?.();
        } catch {
          // Ignore cleanup errors on dispose.
        }
        live = false;
        for (const [, pending] of pendingRpc) pending.reject(new Error("Plugin was turned off"));
        pendingRpc.clear();
        postToHost({ type: "guest:disposed" });
        break;
    }
  });

  postToHost({ type: "guest:boot" });
}

bootGuest();
