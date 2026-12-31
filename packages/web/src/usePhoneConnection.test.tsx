// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RemoteConnectionPhase } from "./remote-client";
import { usePhoneConnection } from "./usePhoneConnection";

let root: Root;
let node: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  node = document.createElement("div");
  root = createRoot(node);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function View({ host, phase }: { host: string | null; phase: RemoteConnectionPhase }) {
  return <span>{usePhoneConnection(host, phase)}</span>;
}
function show(phase: RemoteConnectionPhase, host: string | null = "a") {
  act(() => root.render(<View host={host} phase={phase} />));
}
function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
  return node.textContent;
}

it("reveals a slow first attempt after three seconds and stays visible across retries", () => {
  show("connecting");
  expect(advance(2999)).toBe("quiet");
  expect(advance(1)).toBe("offline");
  show("offline");
  show("connecting");
  expect(node.textContent).toBe("offline");
  show("connected");
  expect(node.textContent).toBe("connected");
});

it("cancels brief drops and starts a fresh window for another host", () => {
  show("offline");
  advance(2000);
  show("connecting");
  expect(advance(1000)).toBe("offline");
  show("offline", "b");
  expect(advance(2999)).toBe("quiet");
  show("connected", "b");
  expect(advance(5000)).toBe("connected");
  show("offline", null);
  expect(node.textContent).toBe("offline");
});

it("counts from foreground resume for a drop while suspended", () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  show("offline");
  expect(advance(9000)).toBe("quiet");
  hidden.mockReturnValue(false);
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(advance(2999)).toBe("quiet");
  expect(advance(1)).toBe("offline");
});
