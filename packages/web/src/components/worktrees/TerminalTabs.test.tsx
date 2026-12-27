import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { findButton } from "../../test-support/find-button";
import { TerminalTabs } from "./TerminalTabs";
import { workspaceTerminal } from "./setup-view";

const setup = { workspaceId: "a", id: "output", purpose: "setup", status: "exited" } as const;
const shell = { workspaceId: "a", id: "interactive", status: "running" } as const;

it("switches between setup output and the running shell without choosing another workspace", () => {
  const list = [{ ...shell, workspaceId: "b", id: "other" }, setup, shell];
  let selected: string | null = null;
  const active = () => workspaceTerminal(list, "a", selected)!;
  const render = () => TerminalTabs({ terminals: list, active: active(), onSelect: id => { selected = id; } });
  expect(active()).toBe(setup);
  findButton(render(), "Shell").props.onClick();
  expect(active()).toBe(shell);
  expect(renderToStaticMarkup(render())).toContain('aria-pressed="true">Shell');
  findButton(render(), "Setup").props.onClick();
  expect(active()).toBe(setup);
});

it("hides the switcher unless both terminals belong to this workspace", () => {
  for (const terminals of [[shell], [setup], [setup, { ...shell, workspaceId: "b" }]]) {
    expect(TerminalTabs({ terminals, active: terminals[0]!, onSelect: () => {} })).toBeNull();
  }
});

it("returns to the chosen shell when two shells are open", () => {
  let selection = "";
  const last = { ...shell, id: "last" };
  const tabs = TerminalTabs({
    terminals: [setup, shell, last], active: setup, onSelect: id => { selection = id; },
  });
  findButton(tabs, "Shell 2").props.onClick();
  expect(selection).toBe(last.id);
});

it("adds a tab and closes only the requested shell without switching tabs", () => {
  const events: string[] = [];
  const tabs = TerminalTabs({
    terminals: [shell, { ...shell, id: "second" }], active: shell,
    onSelect: id => events.push("select " + id),
    onClose: id => events.push("close " + id),
    onAdd: () => events.push("new"),
  });
  findButton(tabs, "+").props.onClick();
  findButton(tabs, "×").props.onClick();
  expect(events).toEqual(["new", "close interactive"]);
});
