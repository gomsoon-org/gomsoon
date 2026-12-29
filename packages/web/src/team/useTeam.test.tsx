// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useTeam } from "./SharePanel";

const project = { id: "p", name: "Demo" };
function Halves() {
  const { notice, buttons } = useTeam([project], project, true);
  return <><div id="notice">{notice}</div><div id="buttons">{buttons}</div></>;
}

it("keeps a failed refresh apart from the buttons, which a phone puts in a menu", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("gomsoonDesktop", {
    team: { call: async () => { throw new Error("unavailable"); }, onUpdate: () => () => {} },
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<Halves />));
  expect(host.querySelector("#notice [role=alert]")!.textContent).toContain("Couldn’t refresh team access.");
  expect(host.querySelector("#buttons")!.textContent).toBe("");
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("opens the requested project without approving a pending claim", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const call = vi.fn(async ({ op }: { op: string }) => ({
    ok: true, value: op === "status" ? {
      configured: true, owned: [{ share: "s1", project: "p", ended: false }], shares: [],
    } : op === "owner.claims" ? [{ body: { invite: "i1", device: "d1", name: "Guest", code: "123456" } }] : [],
  }));
  vi.stubGlobal("gomsoonDesktop", { team: { call, onUpdate: () => () => {} } });
  HTMLDialogElement.prototype.showModal = vi.fn();
  HTMLDialogElement.prototype.close = vi.fn();
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  const previous = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  const scroll = vi.fn();
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: scroll });
  const approval = { share: "s1", invite: "i1", device: "d1" };
  function View() {
    return useTeam([project], project, true, approval).panel;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<View />));
    expect(scroll).not.toHaveBeenCalled();
    act(() => vi.advanceTimersToNextFrame());
    expect(scroll).toHaveBeenCalledWith({ block: "center" });
    expect(host.textContent).toContain("Approve Guest");
    expect(host.querySelector("input[type=checkbox]:checked")).toBeNull();
    expect(call.mock.calls.flat()).not.toContainEqual(expect.objectContaining({ action: "approve" }));
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    if (previous) Object.defineProperty(Element.prototype, "scrollIntoView", previous);
    else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    vi.unstubAllGlobals();
  }
});
