import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { TerminalSessionSummary } from "@gomsoon/protocol";
import type { DaemonWsClient, TerminalSizeOwner, TerminalWsEvent } from "../api";
import { TerminalReplay } from "../lib/terminal-replay";
import { SharedTerminalSize } from "../lib/terminal-size";

export interface PtyTerminalProps {
  tabs?: React.ReactNode;
  workspaceId: string;
  cwd: string;
  terminal: TerminalSessionSummary | null;
  wsClient: DaemonWsClient | null;
  wsConnected: boolean;
  creating: boolean;
  error: string | null;
  subscribeTerminalEvents: (listener: (event: TerminalWsEvent) => void) => () => void;
  onCreateTerminal: (cols: number, rows: number) => void;
  onRestartTerminal: (cols: number, rows: number) => void;
  onKillTerminal: (terminalId: string) => void;
  onHide?: () => void;
}

const HELPER_KEYS: ReadonlyArray<{ label: string; seq: string }> = [
  { label: "Ctrl+C", seq: "\x03" },
  { label: "Ctrl+D", seq: "\x04" },
  { label: "Tab", seq: "\t" },
  { label: "Esc", seq: "\x1b" },
  { label: "←", seq: "\x1b[D" },
  { label: "→", seq: "\x1b[C" },
  { label: "↑", seq: "\x1b[A" },
  { label: "↓", seq: "\x1b[B" },
  { label: "Ctrl+L", seq: "\x0c" },
];

const isWindowInUse = () => document.visibilityState === "visible" && document.hasFocus();

/** Shows a screen that was drawn for another device in full, however small this pane is. */
function shrinkToPane(pane: HTMLElement, shrink: boolean): void {
  const element = pane.querySelector<HTMLElement>(".xterm");
  const screen = pane.querySelector<HTMLElement>(".xterm-screen");
  if (!element || !screen) return;
  element.style.width = "";
  element.style.transform = "";
  if (!shrink) return;
  const { paddingLeft, paddingRight, paddingTop, paddingBottom } = getComputedStyle(element);
  const width = screen.offsetWidth + parseFloat(paddingLeft) + parseFloat(paddingRight);
  const height = screen.offsetHeight + parseFloat(paddingTop) + parseFloat(paddingBottom);
  const scale = Math.min(1, pane.clientWidth / width, pane.clientHeight / height);
  element.style.width = `${width}px`;
  if (scale > 0 && scale < 1) element.style.transform = `scale(${scale})`;
}

export function PtyTerminal({
  tabs,
  cwd,
  terminal,
  wsClient,
  wsConnected,
  creating,
  error,
  subscribeTerminalEvents,
  onCreateTerminal,
  onRestartTerminal,
  onKillTerminal,
  onHide,
}: PtyTerminalProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const sizeRef = useRef<SharedTerminalSize | null>(null);
  const [sizeOwner, setSizeOwner] = useState<TerminalSizeOwner | null>(null);
  const terminalIdRef = useRef<string | null>(terminal?.id ?? null);
  const wsClientRef = useRef<DaemonWsClient | null>(wsClient);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const ctrlArmedRef = useRef(false);
  const replayRef = useRef(new TerminalReplay());
  const touchStartYRef = useRef<number | null>(null);
  const [exitedCode, setExitedCode] = useState<number | null>(
    terminal?.status === "exited" ? (terminal.exitCode ?? 0) : null,
  );

  terminalIdRef.current = terminal?.id ?? null;
  wsClientRef.current = wsClient;
  ctrlArmedRef.current = ctrlArmed;

  useEffect(() => {
    setExitedCode(terminal?.status === "exited" ? (terminal.exitCode ?? 0) : null);
  }, [terminal?.id, terminal?.status, terminal?.exitCode]);

  // Mount xterm instance once for this terminal pane
  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    const xterm = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.35,
      fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace',
      theme: {
        background: "#0d0d0f",
        foreground: "#e5e7eb",
        cursor: "#10a37f",
        selectionBackground: "rgba(16, 163, 127, 0.28)",
        black: "#18181b",
        red: "#f87171",
        green: "#34d399",
        yellow: "#fbbf24",
        blue: "#60a5fa",
        magenta: "#c084fc",
        cyan: "#22d3ee",
        white: "#f3f4f6",
      },
    });
    const fitAddon = new FitAddon();
    xterm.loadAddon(fitAddon);
    xterm.open(container);
    termRef.current = xterm;

    const size = new SharedTerminalSize({
      term: xterm,
      room: () => fitAddon.proposeDimensions() ?? null,
      send: (message) => {
        const terminalId = terminalIdRef.current;
        if (terminalId) {
          wsClientRef.current?.send({ type: "terminal_resize", terminalId, ...message });
        }
      },
      onOwner: setSizeOwner,
    });
    sizeRef.current = size;
    size.roomChanged();

    // Coming back to the window makes this the device in use, as opening the terminal does below.
    const lookedAt = () => {
      if (isWindowInUse()) size.used();
    };
    window.addEventListener("focus", lookedAt);
    document.addEventListener("visibilitychange", lookedAt);

    const dataDisp = xterm.onData((raw) => {
      const tid = terminalIdRef.current;
      if (!tid || replayRef.current.active || !size.accepts(raw)) return;
      let data = raw;
      if (ctrlArmedRef.current && raw.length === 1) {
        const code = raw.toUpperCase().charCodeAt(0);
        if (code >= 64 && code <= 95) {
          data = String.fromCharCode(code - 64);
        }
        setCtrlArmed(false);
      }
      wsClientRef.current?.send({
        type: "terminal_input",
        terminalId: tid,
        data,
      });
    });

    const observer = new ResizeObserver(() => {
      size.roomChanged();
      shrinkToPane(container, size.owner === "other");
    });
    observer.observe(container);
    const screen = container.querySelector(".xterm-screen");
    if (screen) observer.observe(screen);

    return () => {
      window.removeEventListener("focus", lookedAt);
      document.removeEventListener("visibilitychange", lookedAt);
      observer.disconnect();
      dataDisp.dispose();
      xterm.dispose();
      termRef.current = null;
      sizeRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    if (hostRef.current) shrinkToPane(hostRef.current, sizeOwner === "other");
  }, [sizeOwner]);

  // A size belongs to one terminal. Runs before the effect below attaches the next one.
  useEffect(() => {
    if (isWindowInUse()) sizeRef.current?.used();
    return () => sizeRef.current?.forget();
  }, [terminal?.id]);

  // Attach/detach WebSocket PTY stream whenever terminalId or connection changes
  useEffect(() => {
    const tid = terminal?.id;
    const xterm = termRef.current;
    const size = sizeRef.current;
    if (!tid || !wsClient || !wsConnected || !xterm || !size) return;

    let attached = true;
    // xterm draws what it is given a little later. A new size counts from its place in the output.
    const inOrder = (change: () => void) => {
      xterm.write("", () => {
        if (attached) change();
      });
    };
    xterm.reset();
    const unsub = subscribeTerminalEvents((ev) => {
      if (ev.terminalId !== tid) return;
      if (ev.type === "terminal_snapshot") {
        inOrder(() => {
          xterm.reset();
          size.snapshot(ev);
        });
        if (ev.data) replayRef.current.write(xterm, ev.data);
        if (ev.status === "exited") {
          inOrder(() => size.ended());
          setExitedCode(ev.exitCode ?? 0);
        }
      } else if (ev.type === "terminal_size") {
        inOrder(() => size.changed(ev));
      } else if (ev.type === "terminal_output") {
        if (ev.replay) replayRef.current.write(xterm, ev.data);
        else xterm.write(ev.data);
      } else if (ev.type === "terminal_exit") {
        setExitedCode(ev.exitCode ?? 0);
        xterm.write(`\r\n\x1b[90m[Process exited with code ${ev.exitCode ?? 0}]\x1b[0m\r\n`);
        inOrder(() => size.ended());
      }
    });

    size.attached();
    wsClient.send({ type: "terminal_attach", terminalId: tid });

    return () => {
      attached = false;
      unsub();
      size.detached();
      wsClient.send({ type: "terminal_detach", terminalId: tid });
    };
  }, [terminal?.id, wsClient, wsConnected, subscribeTerminalEvents]);

  const roomForNew = (): [number, number] => {
    const room = sizeRef.current?.room();
    return [room?.cols ?? 80, room?.rows ?? 24];
  };

  const sendKeySequence = (seq: string) => {
    if (!terminal || !wsClient) return;
    sizeRef.current?.used();
    wsClient.send({ type: "terminal_input", terminalId: terminal.id, data: seq });
  };

  return (
    <div className="ws-term-pane" aria-label="Embedded PTY terminal">
      {tabs}
      <div className="ws-term-bar gm-mono">
        <span className="ws-term-title">
          <span
            className={`ws-dot ${
              terminal && exitedCode === null && wsConnected
                ? "done"
                : exitedCode !== null
                  ? "error"
                  : "pending"
            }`}
            aria-hidden="true"
          />
          <span>
            {terminal ? terminal.shell.split("/").at(-1) : "shell"} ·{" "}
            {cwd.split("/").filter(Boolean).at(-1) ?? cwd}
          </span>
          {exitedCode !== null && <span className="ws-badge red">Exited ({exitedCode})</span>}
        </span>

        <div className="ws-term-actions">
          {!terminal ? (
            <button
              type="button"
              className="ws-key-btn"
              disabled={creating}
              onClick={() => onCreateTerminal(...roomForNew())}
            >
              {creating ? "Starting…" : "Start shell"}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="ws-key-btn"
                onClick={() => termRef.current?.clear()}
              >
                Clear
              </button>
              {(!terminal.purpose || !tabs) && (
                <button
                  type="button"
                  className="ws-key-btn"
                  disabled={creating}
                  onClick={() => terminal.purpose ? onCreateTerminal(...roomForNew()) : onRestartTerminal(...roomForNew())}
                >
                  {terminal.purpose ? "Start shell" : "Restart"}
                </button>
              )}
              <button
                type="button"
                className="ws-key-btn"
                onClick={() => onKillTerminal(terminal.id)}
              >
                Kill
              </button>
            </>
          )}
          {onHide && (
            <button type="button" className="ws-key-btn" onClick={onHide}>
              Hide
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="gm-banner error" role="alert" style={{ margin: 8 }}>
          <span>Terminal error: {error}</span>
        </div>
      )}

      {sizeOwner === "other" && (
        <div className="ws-term-size">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="1.5" y="3" width="9" height="7" rx="1.2" stroke="currentColor" strokeWidth="1.4" />
            <rect x="9.5" y="6" width="5" height="8" rx="1.2" fill="#141416" stroke="currentColor" strokeWidth="1.4" />
          </svg>
          <span role="status">Sized for another device</span>
          <button
            type="button"
            className="ws-key-btn"
            onClick={(e) => {
              sizeRef.current?.used();
              // The button goes away. A tap must not open the keyboard of a phone, though.
              if (e.detail === 0) termRef.current?.focus();
            }}
          >
            Use here
          </button>
        </div>
      )}

      <div
        className="ws-xterm-host"
        ref={hostRef}
        onPointerDown={() => sizeRef.current?.used()}
        onKeyDownCapture={() => sizeRef.current?.used()}
        onClick={() => termRef.current?.focus()}
        onTouchStart={(e) => {
          touchStartYRef.current = e.touches[0]?.clientY ?? null;
        }}
        onTouchMove={(e) => {
          const prevY = touchStartYRef.current;
          const nextY = e.touches[0]?.clientY;
          if (prevY === null || nextY === undefined) return;
          const delta = prevY - nextY;
          if (Math.abs(delta) >= 18) {
            termRef.current?.scrollLines(delta > 0 ? 2 : -2);
            touchStartYRef.current = nextY;
          }
        }}
        onTouchEnd={() => {
          touchStartYRef.current = null;
        }}
      />

      <div className="ws-term-keys" aria-label="Terminal helper keys">
        <button
          type="button"
          className={`ws-key-btn gm-mono${ctrlArmed ? " active" : ""}`}
          aria-pressed={ctrlArmed}
          disabled={!terminal || exitedCode !== null}
          onClick={() => setCtrlArmed((v) => !v)}
        >
          Ctrl
        </button>
        {HELPER_KEYS.map((item) => (
          <button
            key={item.label}
            type="button"
            className="ws-key-btn gm-mono"
            disabled={!terminal || exitedCode !== null}
            onClick={() => sendKeySequence(item.seq)}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}
