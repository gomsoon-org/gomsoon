export interface PowerMonitorLike {
  on(event: "resume" | "unlock-screen", listener: () => void): unknown;
  off?(event: "resume" | "unlock-screen", listener: () => void): unknown;
  removeListener?(event: "resume" | "unlock-screen", listener: () => void): unknown;
}

export interface ReconnectableDaemon {
  reconnectRelayNow(): void;
}

export interface PowerMonitorReconnectOptions {
  debounceMs?: number;
  now?: () => number;
  /** Anything else that has to reach out again after sleep. */
  onWake?: () => void;
}

export function attachPowerMonitorReconnect(
  monitor: PowerMonitorLike,
  daemon: ReconnectableDaemon,
  options: PowerMonitorReconnectOptions = {},
): () => void {
  const debounceMs = options.debounceMs ?? 1500;
  const now = options.now ?? (() => Date.now());
  let lastTriggerAt = -Infinity;

  const trigger = () => {
    const current = now();
    if (current - lastTriggerAt < debounceMs) return;
    lastTriggerAt = current;
    daemon.reconnectRelayNow();
    options.onWake?.();
  };

  monitor.on("resume", trigger);
  monitor.on("unlock-screen", trigger);

  return () => {
    if (monitor.off) {
      monitor.off("resume", trigger);
      monitor.off("unlock-screen", trigger);
    } else if (monitor.removeListener) {
      monitor.removeListener("resume", trigger);
      monitor.removeListener("unlock-screen", trigger);
    }
  };
}
