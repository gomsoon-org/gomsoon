// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLatestHandlers } from "./latest-handlers";

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => { vi.unstubAllGlobals(); });

it("keeps the same function, which calls the newest handler", () => {
  type Handlers = { open: (id: string) => string; order?: () => void };
  const seen: Handlers[] = [];
  function Harness(props: Handlers) {
    seen.push(useLatestHandlers<Handlers>({ open: props.open, order: props.order }));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Harness open={(id) => `old ${id}`} order={() => undefined} />));
  act(() => root.render(<Harness open={(id) => `new ${id}`} />));
  expect(seen[1]!.open).toBe(seen[0]!.open);
  expect(seen[0]!.open("a")).toBe("new a");
  expect(seen[0]!.order).toBeTypeOf("function");
  // An action that is no longer offered is left out.
  expect(seen[1]!.order).toBeUndefined();
  act(() => root.unmount());
});
