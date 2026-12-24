/**
 * A card may arrive under a finger that was aiming at something else, such as with the second click
 * of a double click. Such a press must not answer it.
 */
import { useEffect, useState, type RefObject } from "react";

/** Says which presses on a card to take, from when cards came and went and where the last press was. */
export function createPressGuard<Card>(now: () => number = Date.now, quietMs = 500, reach = 24) {
  const arrived = new Map<Card, number>();
  const left = new Map<Card, number>();
  let last: { x: number; y: number; at: number; card: Card | null } | null = null;
  return {
    came(card: Card): void {
      left.delete(card);
      arrived.set(card, now());
    },
    went(card: Card): void {
      arrived.delete(card);
      // Only the one that was pressed is asked about.
      if (card === last?.card) left.set(card, now());
    },
    /** A press with a pointer, on a card or elsewhere. One that is not taken changes nothing. */
    press(x: number, y: number, card: Card | null): boolean {
      const at = now();
      if (card !== null) {
        if (at - (arrived.get(card) ?? -Infinity) < quietMs) return false;
        if (last && card !== last.card && Math.hypot(x - last.x, y - last.y) <= reach) {
          const gone = last.card === null ? undefined : left.get(last.card);
          if (at - Math.max(last.at, gone ?? -Infinity) < quietMs) return false;
        }
      }
      left.clear();
      last = { x, y, at, card };
      return true;
    },
  };
}

/** The card an element is on: the nearest `ui.Card`, or else what stands directly in the box. */
function cardOf(element: Element, box: Element): Element | null {
  if (!box.contains(element) || element === box) return null;
  const card = element.closest(".pl-card");
  if (card && box.contains(card)) return card;
  let outer = element;
  while (outer.parentElement !== box) outer = outer.parentElement!;
  return outer;
}

/** Keeps presses that were meant for something else from the cards in `box`. */
export function usePressGuard(box: RefObject<HTMLElement | null>): void {
  const [guard] = useState(() => createPressGuard<Element>());
  useEffect(() => {
    const cards = box.current;
    if (!cards) return;
    const changes = new MutationObserver((records) => {
      for (const record of records) {
        const each = (nodes: NodeList, note: (card: Element) => void) => {
          for (const node of nodes) {
            if (!(node instanceof Element)) continue;
            if (record.target === cards || node.matches(".pl-card")) note(node);
            node.querySelectorAll(".pl-card").forEach(note);
          }
        };
        each(record.removedNodes, guard.went);
        each(record.addedNodes, guard.came);
      }
    });
    changes.observe(cards, { childList: true, subtree: true });
    // Heard before the app's own handlers, and also for presses outside the cards, such as on a
    // permission request that goes away and leaves a card in its place.
    const press = (event: MouseEvent) => {
      // A press from the keyboard has no `detail`, and goes where the focus is, which does not slide.
      if (event.detail === 0 || !(event.target instanceof Element)) return;
      if (guard.press(event.clientX, event.clientY, cardOf(event.target, cards))) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("click", press, true);
    return () => {
      changes.disconnect();
      window.removeEventListener("click", press, true);
    };
  }, [box, guard]);
}
