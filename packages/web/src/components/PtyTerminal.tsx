import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { TerminalSessionSummary } from "@gomsoon/protocol";
import type { DaemonWsClient, TerminalWsEvent } from "../api";
import { TerminalReplay } from "../lib/terminal-replay";

export interface PtyTerminalProps {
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

export function PtyTerminal({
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
  const fitRef = useRef<FitAddon | null>(null);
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
    fitRef.current = fitAddon;

    const tryFit = () => {
      try {
        fitAddon.fit();
        const tid = terminalIdRef.current;
        if (tid && xterm.cols >= 20 && xterm.rows >= 5) {
          wsClientRef.current?.send({
            type: "terminal_resize",
            terminalId: tid,
            cols: xterm.cols,
            rows: xterm.rows,
          });
        }
      } catch {
        // Container might be hidden (display: none) during mobile tab switches.
      }
    };

    tryFit();

    const dataDisp = xterm.onData((raw) => {
      const tid = terminalIdRef.current;
      if (!tid || replayRef.current.active) return;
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
      tryFit();
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      dataDisp.dispose();
      xterm.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, []);

  // Attach/detach WebSocket PTY stream whenever terminalId or connection changes
  useEffect(() => {
    const tid = terminal?.id;
    const xterm = termRef.current;
    if (!tid || !wsClient || !wsConnected || !xterm) return;

    xterm.reset();
    const unsub = subscribeTerminalEvents((ev) => {
      if (ev.terminalId !== tid) return;
      if (ev.type === "terminal_snapshot") {
        xterm.reset();
        if (ev.data) replayRef.current.write(xterm, ev.data);
        if (ev.status === "exited") {
          setExitedCode(ev.exitCode ?? 0);
        }
      } else if (ev.type === "terminal_output") {
        if (ev.replay) replayRef.current.write(xterm, ev.data);
        else xterm.write(ev.data);
      } else if (ev.type === "terminal_exit") {
        setExitedCode(ev.exitCode ?? 0);
        xterm.write(`\r\n\x1b[90m[Process exited with code ${ev.exitCode ?? 0}]\x1b[0m\r\n`);
      }
    });

    wsClient.send({ type: "terminal_attach", terminalId: tid });
    try {
      fitRef.current?.fit();
      if (xterm.cols >= 20 && xterm.rows >= 5) {
        wsClient.send({
          type: "terminal_resize",
          terminalId: tid,
          cols: xterm.cols,
          rows: xterm.rows,
        });
      }
    } catch {
      // Ignore fit while hidden
    }

    return () => {
      unsub();
      wsClient.send({ type: "terminal_detach", terminalId: tid });
    };
  }, [terminal?.id, wsClient, wsConnected, subscribeTerminalEvents]);

  const currentCols = () => Math.max(20, termRef.current?.cols ?? 80);
  const currentRows = () => Math.max(5, termRef.current?.rows ?? 24);

  const sendKeySequence = (seq: string) => {
    if (!terminal || !wsClient) return;
    wsClient.send({ type: "terminal_input", terminalId: terminal.id, data: seq });
  };

  return (
    <div className="ws-term-pane" aria-label="Embedded PTY terminal">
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
              onClick={() => onCreateTerminal(currentCols(), currentRows())}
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
              <button
                type="button"
                className="ws-key-btn"
                disabled={creating}
                onClick={() => onRestartTerminal(currentCols(), currentRows())}
              >
                Restart
              </button>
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

      <div
        className="ws-xterm-host"
        ref={hostRef}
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
