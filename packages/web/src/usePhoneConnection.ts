import { useEffect, useState } from "react";
import type { RemoteConnectionPhase } from "./remote-client";

// Presentation only. Sending and sync always use the real connection.
export function usePhoneConnection(host: string | null, phase: RemoteConnectionPhase) {
  const down = phase !== "connected" ? host : null;
  const [elapsed, setElapsed] = useState<string | null>(null);

  useEffect(() => {
    setElapsed(null);
    if (!down) return;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(() => setElapsed(down), 3000);
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [down]);

  if (!down) return phase;
  return elapsed === down ? "offline" : "quiet";
}
