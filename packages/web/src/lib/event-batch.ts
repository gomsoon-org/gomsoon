/** Long enough to join the pieces of a reply, and too short to see. */
const BATCH_MS = 50;

/**
 * Hands over events in the order they came. One that may wait is held for a moment while others
 * like it keep coming, so that a stream of small changes is drawn a few times a second.
 */
export function batchEvents<T>(apply: (events: T[]) => void, mayWait: (event: T) => boolean, ms = BATCH_MS) {
  let held: T[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!held.length) return;
    const events = held;
    held = [];
    apply(events);
  };
  const rest = () => {
    timer = setTimeout(() => {
      const more = held.length > 0;
      flush();
      if (more) rest();
    }, ms);
  };

  return {
    push(event: T) {
      held.push(event);
      if (!mayWait(event)) flush();
      else if (timer === undefined) {
        flush();
        rest();
      }
    },
    flush,
  };
}
