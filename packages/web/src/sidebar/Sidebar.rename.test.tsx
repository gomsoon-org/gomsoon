// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SidebarCatalogSchema, SidebarStateSchema, projectSidebarView } from "@gomsoon/protocol";
import { Sidebar } from "./Sidebar";
import type { SidebarSyncController } from "./useDaemonSidebarSync";

it("edits the targeted row without opening it, preserves failed edits and respects composition", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const catalog = SidebarCatalogSchema.parse({ projects: [], workspaces: [{
    id: "target", name: "Original", projectId: null, status: "active",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }, {
    id: "other", name: "Second", projectId: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }] });
  const sidebarState = SidebarStateSchema.parse({});
  const selectWorkspace = vi.fn();
  const controller = { catalog, sidebarState, projected: projectSidebarView(catalog, sidebarState),
    isPinned: () => false, selectWorkspace } as unknown as SidebarSyncController;
  const save = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const open = () => {
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="More actions for Original"]')!.click());
    const item = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find(el => el.textContent === "Rename…");
    expect(item).toBeDefined();
    act(() => item!.click());
    return host.querySelector<HTMLInputElement>('input[aria-label="Chat title"]')!;
  };
  try {
    act(() => root.render(<Sidebar controller={controller} onRenameChat={save} />));
    const field = open();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("Original");
    const key = (key: string, isComposing = false) => {
      field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key, isComposing }));
    };
    const type = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    type("  ");
    act(() => key("Enter"));
    type("  New name  ");
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="More actions for Second"]')!.click());
    const other = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find(el => el.textContent === "Rename…");
    expect(other?.disabled).toBe(true);
    act(() => document.body.click());
    act(() => key("Enter", true));
    expect(save).not.toHaveBeenCalled();
    await act(async () => key("Enter"));
    expect(save).toHaveBeenCalledWith("target", "New name");
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
    expect(field.value.trim()).toBe("New name");
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Save title"]')!.click());
    expect(host.contains(field)).toBe(false);
    const again = open();
    act(() => { again.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })); });
    expect(host.contains(again)).toBe(false);
    expect(save).toHaveBeenCalledTimes(2);
    expect(selectWorkspace).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
