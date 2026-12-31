import { useCallback, useState, type KeyboardEvent } from "react";
import { APP_SHORTCUTS, shortcuts } from "../shortcuts/app";

/** A press of find (0), next (1) or previous (-1), for one open file. */
export type FindRequest = { file: string; step: 0 | 1 | -1; nonce: number };
const STEPS: Record<string, FindRequest["step"]> = { "app.find": 0, "app.next": 1, "app.prev": -1 };

/** Sends the find shortcuts to the given file instead of to the chat. */
export function usePageFind(file: string | null) {
  const [request, setRequest] = useState<FindRequest | null>(null);
  const ask = useCallback((step: FindRequest["step"]) => {
    if (file) setRequest(last => ({ file, step, nonce: (last?.nonce ?? 0) + 1 }));
  }, [file]);
  const onKeyDown = useCallback((event: KeyboardEvent) => {
    const hit = file && shortcuts.match(APP_SHORTCUTS.filter(item => item.id in STEPS), event.nativeEvent, false);
    if (!hit) return;
    event.preventDefault();
    event.stopPropagation();
    ask(STEPS[hit.id]!);
  }, [file, ask]);
  return { request, ask, onKeyDown };
}
export type PageFind = ReturnType<typeof usePageFind>;
