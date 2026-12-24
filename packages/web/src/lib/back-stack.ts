import { useEffect, useRef } from "react";

/**
 * What the Android back button closes, newest first. A layer is anything that sits over the chat:
 * a drawer, a menu, a dialog, the settings screen, or a tab other than the chat.
 */
export interface BackStack {
  /** Adds a layer and returns the function that removes it. */
  open(close: () => void): () => void;
  /** Closes the newest layer. False when there is none. */
  back(): boolean;
}

export function createBackStack(): BackStack {
  const layers: Array<{ close: () => void }> = [];
  return {
    open(close) {
      const layer = { close };
      layers.push(layer);
      return () => {
        const index = layers.indexOf(layer);
        if (index >= 0) layers.splice(index, 1);
      };
    },
    back() {
      const top = layers[layers.length - 1];
      top?.close();
      return top !== undefined;
    },
  };
}

export const backStack = createBackStack();

/** Registers a layer while `active`. A new `close` on a later render keeps the layer's place. */
export function useBackHandler(active: boolean, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!active) return;
    return backStack.open(() => latest.current());
  }, [active]);
}
