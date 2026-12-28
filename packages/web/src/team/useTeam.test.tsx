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
