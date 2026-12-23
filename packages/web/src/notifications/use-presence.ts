import { useEffect, useRef, useState } from "react";
import { Presence } from "./presence";

const INPUT_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel"] as const;
const CHECK_MS = 15_000;

/**
 * Keeps the daemon told of the chat on screen.
 * `connection` changes each time the connection to the daemon is new.
 */
export function usePresence(
  chatId: string | null,
  send: (chatId: string | null) => boolean,
  connection: number,
): void {
  const sendRef = useRef(send);
  sendRef.current = send;
  const [presence] = useState(
    () =>
      new Presence(
        {
          isVisible: () => document.visibilityState === "visible",
          hasFocus: () => document.hasFocus(),
          now: Date.now,
        },
        (next) => sendRef.current(next),
      ),
  );

  useEffect(() => presence.show(chatId), [presence, chatId]);
  useEffect(() => presence.reconnected(), [presence, connection]);

  useEffect(() => {
    const input = () => presence.input();
    const update = () => presence.update();
    for (const name of INPUT_EVENTS) window.addEventListener(name, input, { passive: true });
    window.addEventListener("focus", input);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    const timer = window.setInterval(update, CHECK_MS);
    return () => {
      for (const name of INPUT_EVENTS) window.removeEventListener(name, input);
      window.removeEventListener("focus", input);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
      window.clearInterval(timer);
    };
  }, [presence]);
}
