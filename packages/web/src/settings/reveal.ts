// Programmatic scroll completion helper (modern-web-guidance: scroll-completion-effects).
// Awaits native scrollIntoView() Promise when supported, falling back to scrollend + idle timer.

export function scrollIntoViewAsync(
  element: HTMLElement,
  options?: ScrollIntoViewOptions,
  scroller: EventTarget = window,
): Promise<void> {
  const prefersReducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const resolvedOptions: ScrollIntoViewOptions = {
    behavior: prefersReducedMotion ? "auto" : "smooth",
    block: "center",
    ...options,
  };
  if (prefersReducedMotion && resolvedOptions.behavior === "smooth") {
    resolvedOptions.behavior = "auto";
  }

  const result: unknown = element.scrollIntoView(resolvedOptions);
  if (result instanceof Promise) {
    return result as Promise<void>;
  }

  return new Promise((resolve) => {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (timeoutId !== null) clearTimeout(timeoutId);
      scroller.removeEventListener("scrollend", finish);
      scroller.removeEventListener("scroll", onScroll);
      resolve();
    };

    const onScroll = () => {
      if (timeoutId !== null) clearTimeout(timeoutId);
      timeoutId = setTimeout(finish, 100);
    };

    scroller.addEventListener("scrollend", finish, { once: true });
    scroller.addEventListener("scroll", onScroll, { passive: true });
    timeoutId = setTimeout(finish, 120);
  });
}
