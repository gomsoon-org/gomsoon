import { useRef } from "react";

// Handlers differ in what they take, and a narrower type would refuse some of them.
type Handler = (...args: any[]) => any;

/**
 * The same functions on every render, each of which calls the newest version. A memoized component
 * then stays as it is while its data does, and its handlers never work with old values.
 */
export function useLatestHandlers<T extends Record<string, Handler | undefined>>(handlers: T): T {
  const latest = useRef(handlers);
  latest.current = handlers;
  const fixed = useRef<Record<string, Handler>>({});
  return Object.fromEntries(
    Object.entries(handlers).map(([name, handler]) => [
      name,
      // What is left out also says that the action is not offered.
      handler && (fixed.current[name] ??= (...args) => latest.current[name]?.(...args)),
    ]),
  ) as T;
}
