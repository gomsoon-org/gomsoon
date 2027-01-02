/**
 * Host side of the isolated plugin UI runtime.
 *
 * - `IsolatedPluginFrame` renders a plugin surface (screen, settings, card, control) inside a
 *   sandboxed iframe (`sandbox="allow-scripts"`, no `allow-same-origin`) with a strict CSP,
 *   allowlisted postMessage RPC bridge, live light/dark theme sync, resize notifications, and
 *   error/timeout containment with a recoverable Reload fallback.
 * - `createIframeControllerRunner` runs a plugin's bundle in a hidden sandboxed iframe to discover
 *   registrations and execute non-UI commands/attachment sources without ever evaluating plugin
 *   code in the main application document.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { guestScript, guestStyles } from "virtual:gomsoon-plugin-sandbox-guest";
import { buildSandboxSrcDoc } from "./sandbox-doc.js";
import {
  PLUGIN_SANDBOX_CHANNEL,
  createSessionToken,
  parseGuestMessage,
  type GuestAction,
  type HostToGuestMessage,
  type PluginManifestSnapshot,
  type PluginSurfaceTarget,
} from "./sandbox-protocol.js";
import { readHostTheme, subscribeHostTheme } from "./theme.js";

const COMBINED_GUEST_STYLES = guestStyles;
const DEFAULT_INIT_TIMEOUT_MS = 5000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 4000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 3000;
const DEFAULT_INVOKE_TIMEOUT_MS = 10 * 60 * 1000;
const CONTROLLER_DISPOSE_GRACE_MS = 250;

export interface SurfaceInvoker {
  invokeCommand(commandId: string): Promise<void>;
}

export interface IsolatedPluginFrameProps {
  pluginId: string;
  pluginName: string;
  code: string;
  surface: PluginSurfaceTarget;
  epoch?: number;
  request: (name: string, input?: unknown) => Promise<unknown>;
  onAction: (action: GuestAction) => void;
  subscribeEvents?: (listener: (name: string, payload: unknown) => void) => () => void;
  onRegisterInvoker?: (invoker: SurfaceInvoker | null) => void;
  onResize?: (height: number) => void;
  onReady?: () => void;
  fallback?: (error: string, reload: () => void) => ReactNode;
  initTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
}

function toGuestAction(msg: Extract<import("./sandbox-protocol.js").GuestToHostMessage, { type: "guest:action" }>): GuestAction {
  switch (msg.action) {
    case "openScreen":
      return { action: "openScreen", screenId: msg.screenId };
    case "openChat":
      return { action: "openChat", agentId: msg.agentId };
    case "openUrl":
      return { action: "openUrl", url: msg.url };
    case "toast":
      return { action: "toast", text: msg.text };
  }
}

export function IsolatedPluginFrame(props: IsolatedPluginFrameProps) {
  const {
    pluginId,
    pluginName,
    code,
    surface,
    epoch = 0,
    request,
    onAction,
    subscribeEvents,
    onRegisterInvoker,
    onResize,
    onReady,
    fallback,
    initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    heartbeatTimeoutMs = DEFAULT_HEARTBEAT_TIMEOUT_MS,
  } = props;

  const [attempt, setAttempt] = useState(0);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [nonFatalError, setNonFatalError] = useState<string | null>(null);
  const [size, setSize] = useState<{ height: number; width?: number } | null>(null);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const latest = useRef({
    request,
    onAction,
    onResize,
    onReady,
    subscribeEvents,
    onRegisterInvoker,
    epoch,
    code,
    pluginId,
    pluginName,
    surface,
  });
  latest.current = {
    request,
    onAction,
    onResize,
    onReady,
    subscribeEvents,
    onRegisterInvoker,
    epoch,
    code,
    pluginId,
    pluginName,
    surface,
  };

  const token = useMemo(() => createSessionToken(), [pluginId, code, attempt]);
  const srcDoc = useMemo(
    () =>
      buildSandboxSrcDoc({
        token,
        guestScript,
        guestStyles: COMBINED_GUEST_STYLES,
        theme: readHostTheme(),
      }),
    [token],
  );

  const reload = useCallback(() => {
    setFatalError(null);
    setNonFatalError(null);
    setSize(null);
    setAttempt((n) => n + 1);
  }, []);

  const postToGuest = useCallback((message: HostToGuestMessage) => {
    iframeRef.current?.contentWindow?.postMessage(message, "*");
  }, []);

  useEffect(() => {
    if (fatalError !== null) return;
    postToGuest({ channel: PLUGIN_SANDBOX_CHANNEL, type: "host:epoch", epoch });
  }, [epoch, fatalError, postToGuest]);

  const surfaceKey = JSON.stringify(surface);
  useEffect(() => {
    if (fatalError !== null) return;
    postToGuest({ channel: PLUGIN_SANDBOX_CHANNEL, type: "host:surface", surface: latest.current.surface });
  }, [surfaceKey, fatalError, postToGuest]);

  useEffect(() => {
    if (fatalError !== null) return;

    let disposed = false;
    let ready = false;
    let invokeSeq = 0;
    let pingSeq = 0;
    let pendingPingId: number | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let heartbeatWaitTimer: ReturnType<typeof setTimeout> | null = null;

    const pendingInvokes = new Map<
      string,
      { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
    >();

    const clearTimers = () => {
      if (initTimer !== null) clearTimeout(initTimer);
      if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
      if (heartbeatWaitTimer !== null) clearTimeout(heartbeatWaitTimer);
      heartbeatTimer = null;
      heartbeatWaitTimer = null;
    };

    const failFatal = (msg: string) => {
      if (disposed) return;
      disposed = true;
      clearTimers();
      for (const [, entry] of pendingInvokes) {
        clearTimeout(entry.timer);
        entry.reject(new Error(msg));
      }
      pendingInvokes.clear();
      setFatalError(msg);
    };

    const initTimer: ReturnType<typeof setTimeout> | null =
      initTimeoutMs > 0
        ? setTimeout(() => {
            if (!ready) {
              failFatal(`${latest.current.pluginName} timed out while starting`);
            }
          }, initTimeoutMs)
        : null;

    const startHeartbeat = () => {
      if (heartbeatIntervalMs <= 0 || heartbeatTimeoutMs <= 0) return;
      heartbeatTimer = setInterval(() => {
        if (disposed || pendingPingId !== null) return;
        const pingId = ++pingSeq;
        pendingPingId = pingId;
        postToGuest({ channel: PLUGIN_SANDBOX_CHANNEL, type: "host:ping", pingId });
        heartbeatWaitTimer = setTimeout(() => {
          if (pendingPingId === pingId) {
            failFatal(`${latest.current.pluginName} stopped responding`);
          }
        }, heartbeatTimeoutMs);
      }, heartbeatIntervalMs);
    };

    const onMessage = (event: MessageEvent) => {
      if (disposed) return;
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      const msg = parseGuestMessage(event.data, token);
      if (!msg) return;

      switch (msg.type) {
        case "guest:boot": {
          postToGuest({
            channel: PLUGIN_SANDBOX_CHANNEL,
            type: "host:init",
            pluginId: latest.current.pluginId,
            pluginName: latest.current.pluginName,
            code: latest.current.code,
            surface: latest.current.surface,
            theme: readHostTheme(),
            epoch: latest.current.epoch,
          });
          break;
        }
        case "guest:ready": {
          if (ready) break;
          ready = true;
          if (initTimer !== null) clearTimeout(initTimer);
          latest.current.onRegisterInvoker?.(invoker);
          startHeartbeat();
          break;
        }
        case "guest:rpc-request": {
          Promise.resolve()
            .then(() => latest.current.request(msg.name, msg.input))
            .then(
              (result) => {
                if (disposed) return;
                postToGuest({
                  channel: PLUGIN_SANDBOX_CHANNEL,
                  type: "host:rpc-response",
                  callId: msg.callId,
                  ok: true,
                  result,
                });
              },
              (error: unknown) => {
                if (disposed) return;
                postToGuest({
                  channel: PLUGIN_SANDBOX_CHANNEL,
                  type: "host:rpc-response",
                  callId: msg.callId,
                  ok: false,
                  error: error instanceof Error ? error.message : String(error),
                });
              },
            );
          break;
        }
        case "guest:action": {
          latest.current.onAction(toGuestAction(msg));
          break;
        }
        case "guest:resize": {
          setSize({ height: msg.height, ...(msg.width === undefined ? {} : { width: msg.width }) });
          latest.current.onResize?.(msg.height);
          if (msg.height > 0) latest.current.onReady?.();
          break;
        }
        case "guest:key": {
          if (iframeRef.current && document.activeElement === iframeRef.current) {
            iframeRef.current.dispatchEvent(
              new KeyboardEvent("keydown", { ...msg.key, bubbles: true, cancelable: true }),
            );
          }
          break;
        }
        case "guest:error": {
          if (msg.fatal) {
            failFatal(msg.message);
          } else {
            setNonFatalError(msg.message);
          }
          break;
        }
        case "guest:invoke-response": {
          const pending = pendingInvokes.get(msg.callId);
          if (!pending) break;
          pendingInvokes.delete(msg.callId);
          clearTimeout(pending.timer);
          if (msg.ok) pending.resolve(msg.result);
          else pending.reject(new Error(msg.error));
          break;
        }
        case "guest:pong": {
          if (pendingPingId === msg.pingId) {
            pendingPingId = null;
            if (heartbeatWaitTimer !== null) {
              clearTimeout(heartbeatWaitTimer);
              heartbeatWaitTimer = null;
            }
          }
          break;
        }
        case "guest:disposed":
          break;
      }
    };

    window.addEventListener("message", onMessage);

    const stopTheme = subscribeHostTheme((theme) => {
      if (!disposed) postToGuest({ channel: PLUGIN_SANDBOX_CHANNEL, type: "host:theme", theme });
    });

    const stopEvents = latest.current.subscribeEvents?.((name, payload) => {
      if (!disposed) postToGuest({ channel: PLUGIN_SANDBOX_CHANNEL, type: "host:event", name, payload });
    });

    const invoker: SurfaceInvoker = {
      invokeCommand: (commandId: string) =>
        new Promise<void>((resolve, reject) => {
          if (disposed) {
            reject(new Error(`${latest.current.pluginName} is not active`));
            return;
          }
          const callId = `cmd-${++invokeSeq}`;
          const timer = setTimeout(() => {
            pendingInvokes.delete(callId);
            reject(new Error(`${latest.current.pluginName} command "${commandId}" timed out`));
          }, DEFAULT_INVOKE_TIMEOUT_MS);
          pendingInvokes.set(callId, {
            resolve: () => resolve(),
            reject,
            timer,
          });
          postToGuest({ channel: PLUGIN_SANDBOX_CHANNEL, type: "host:invoke-command", callId, commandId });
        }),
    };

    return () => {
      disposed = true;
      latest.current.onRegisterInvoker?.(null);
      clearTimers();
      window.removeEventListener("message", onMessage);
      stopTheme();
      stopEvents?.();
      for (const [, entry] of pendingInvokes) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`${latest.current.pluginName} was unloaded`));
      }
      pendingInvokes.clear();
      postToGuest({ channel: PLUGIN_SANDBOX_CHANNEL, type: "host:dispose" });
    };
  }, [token, fatalError, initTimeoutMs, heartbeatIntervalMs, heartbeatTimeoutMs, postToGuest]);

  if (fatalError !== null) {
    if (fallback) return <>{fallback(fatalError, reload)}</>;
    return (
      <p className="pl-failure" role="alert">
        <span>
          {pluginName} failed: {fatalError}
        </span>
        <button type="button" className="ws-btn" onClick={reload}>
          Reload
        </button>
      </p>
    );
  }

  const isFullHeight = surface.kind === "screen" || surface.kind === "workbenchTab";
  const isInline = surface.kind === "control" || surface.kind === "sidebarBadge";
  const maxInlineWidth = surface.kind === "sidebarBadge" ? 160 : 240;
  const isCollapsed = !isFullHeight && size !== null && size.height === 0;
  const frameStyle = isFullHeight
    ? { width: "100%", height: "100%", flex: 1, border: 0 }
    : isInline
      ? {
          width: isCollapsed ? "0px" : size?.width !== undefined ? `${Math.min(size.width, maxInlineWidth)}px` : "0px",
          maxWidth: `${maxInlineWidth}px`,
          height: size !== null ? `${size.height}px` : "0px",
          border: 0,
        }
      : { width: "100%", height: size !== null ? `${size.height}px` : "0px", border: 0 };

  return (
    <div className={`pl-frame-wrap${isFullHeight ? " screen" : ""}${isInline ? " control" : ""}${isCollapsed ? " collapsed" : ""}`}>
      <iframe
        key={token}
        ref={iframeRef}
        title={`${pluginName} ${surface.kind}`}
        className="pl-frame"
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
        style={frameStyle}
      />
      {nonFatalError !== null && (
        <p className="pl-failure" role="alert">
          <span>
            {pluginName}: {nonFatalError}
          </span>
          <button type="button" className="ws-btn" onClick={() => setNonFatalError(null)}>
            Dismiss
          </button>
        </p>
      )}
    </div>
  );
}

export interface ControllerInstance {
  manifest: PluginManifestSnapshot;
  invokeCommand(commandId: string): Promise<void>;
  invokeSource(sourceId: string, action: "search" | "read", arg: string): Promise<unknown>;
  publish(name: string, payload: unknown): void;
  setEpoch(epoch: number): void;
  dispose(): void;
}

export interface ControllerHostCallbacks {
  pluginId: string;
  pluginName: string;
  code: string;
  epoch: number;
  request: (name: string, input?: unknown) => Promise<unknown>;
  onAction: (action: GuestAction) => void;
}

export type PluginControllerRunner = (callbacks: ControllerHostCallbacks) => Promise<ControllerInstance>;

/**
 * Runs a plugin bundle inside a hidden sandboxed iframe (`sandbox="allow-scripts"`) to collect its
 * manifest registrations and execute non-UI commands/attachment sources off the main document.
 */
export function createIframeControllerRunner(options?: { initTimeoutMs?: number }): PluginControllerRunner {
  const initTimeoutMs = options?.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;

  return (callbacks: ControllerHostCallbacks): Promise<ControllerInstance> =>
    new Promise<ControllerInstance>((resolve, reject) => {
      if (typeof document === "undefined" || !document.body) {
        reject(new Error("Sandboxed plugin frames require a browser document"));
        return;
      }

      const token = createSessionToken();
      const iframe = document.createElement("iframe");
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.setAttribute("referrerpolicy", "no-referrer");
      iframe.setAttribute("aria-hidden", "true");
      iframe.title = `${callbacks.pluginName} controller`;
      iframe.style.display = "none";

      let settled = false;
      let disposed = false;
      let disposeTimer: ReturnType<typeof setTimeout> | null = null;
      let invokeSeq = 0;

      const pendingInvokes = new Map<
        string,
        { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
      >();

      const post = (msg: HostToGuestMessage) => {
        iframe.contentWindow?.postMessage(msg, "*");
      };

      const finishDomCleanup = () => {
        if (disposeTimer !== null) {
          clearTimeout(disposeTimer);
          disposeTimer = null;
        }
        window.removeEventListener("message", onMessage);
        iframe.remove();
      };

      const cleanupDom = (immediate = false) => {
        if (disposed) return;
        disposed = true;
        clearTimeout(timer);
        for (const [, entry] of pendingInvokes) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`${callbacks.pluginName} was turned off`));
        }
        pendingInvokes.clear();
        post({ channel: PLUGIN_SANDBOX_CHANNEL, type: "host:dispose" });
        if (immediate || !settled) {
          finishDomCleanup();
        } else {
          disposeTimer = setTimeout(finishDomCleanup, CONTROLLER_DISPOSE_GRACE_MS);
        }
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanupDom(true);
          reject(new Error(`${callbacks.pluginName} timed out while starting`));
        }
      }, initTimeoutMs);

      const invoke = (
        msg:
          | Omit<Extract<HostToGuestMessage, { type: "host:invoke-command" }>, "channel" | "callId">
          | Omit<Extract<HostToGuestMessage, { type: "host:invoke-source" }>, "channel" | "callId">,
      ): Promise<unknown> =>
        new Promise((res, rej) => {
          if (disposed) {
            rej(new Error(`${callbacks.pluginName} was turned off`));
            return;
          }
          const callId = `ctrl-${++invokeSeq}`;
          const invokeTimer = setTimeout(() => {
            pendingInvokes.delete(callId);
            rej(new Error(`${callbacks.pluginName} timed out`));
          }, DEFAULT_INVOKE_TIMEOUT_MS);
          pendingInvokes.set(callId, { resolve: res, reject: rej, timer: invokeTimer });
          post({ ...msg, channel: PLUGIN_SANDBOX_CHANNEL, callId } as HostToGuestMessage);
        });

      const onMessage = (event: MessageEvent) => {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
        const msg = parseGuestMessage(event.data, token);
        if (!msg) return;
        if (disposed) {
          if (msg.type === "guest:disposed") finishDomCleanup();
          return;
        }

        switch (msg.type) {
          case "guest:boot":
            post({
              channel: PLUGIN_SANDBOX_CHANNEL,
              type: "host:init",
              pluginId: callbacks.pluginId,
              pluginName: callbacks.pluginName,
              code: callbacks.code,
              surface: { kind: "controller" },
              theme: readHostTheme(),
              epoch: callbacks.epoch,
            });
            break;

          case "guest:ready":
            if (settled) break;
            settled = true;
            clearTimeout(timer);
            resolve({
              manifest: msg.manifest,
              invokeCommand: async (commandId) => {
                await invoke({ type: "host:invoke-command", commandId });
              },
              invokeSource: (sourceId, action, arg) =>
                invoke({ type: "host:invoke-source", sourceId, action, arg }),
              publish: (name, payload) => {
                if (!disposed) post({ channel: PLUGIN_SANDBOX_CHANNEL, type: "host:event", name, payload });
              },
              setEpoch: (epoch) => {
                if (!disposed) post({ channel: PLUGIN_SANDBOX_CHANNEL, type: "host:epoch", epoch });
              },
              dispose: cleanupDom,
            });
            break;

          case "guest:error":
            if (!settled && msg.fatal) {
              settled = true;
              cleanupDom();
              reject(new Error(msg.message));
            }
            break;

          case "guest:rpc-request":
            Promise.resolve()
              .then(() => callbacks.request(msg.name, msg.input))
              .then(
                (result) => {
                  if (!disposed) {
                    post({ channel: PLUGIN_SANDBOX_CHANNEL, type: "host:rpc-response", callId: msg.callId, ok: true, result });
                  }
                },
                (error: unknown) => {
                  if (!disposed) {
                    post({
                      channel: PLUGIN_SANDBOX_CHANNEL,
                      type: "host:rpc-response",
                      callId: msg.callId,
                      ok: false,
                      error: error instanceof Error ? error.message : String(error),
                    });
                  }
                },
              );
            break;

          case "guest:action": {
            callbacks.onAction(toGuestAction(msg));
            break;
          }

          case "guest:invoke-response": {
            const entry = pendingInvokes.get(msg.callId);
            if (!entry) break;
            pendingInvokes.delete(msg.callId);
            clearTimeout(entry.timer);
            if (msg.ok) entry.resolve(msg.result);
            else entry.reject(new Error(msg.error));
            break;
          }

          case "guest:pong":
          case "guest:resize":
          case "guest:key":
          case "guest:disposed":
            break;
        }
      };

      window.addEventListener("message", onMessage);
      iframe.srcdoc = buildSandboxSrcDoc({
        token,
        guestScript,
        guestStyles: "",
        theme: readHostTheme(),
      });
      document.body.appendChild(iframe);
    });
}
