// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarCatalogSchema, SidebarStateSchema, projectSidebarView } from "@gomsoon/protocol";
import { Sidebar } from "./Sidebar";
import type { SidebarSyncController } from "./useDaemonSidebarSync";

describe("Sidebar workspace auto-review toggle", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("shows Auto-review permissions ON/OFF in workspace menu and calls toggle callback with cwd", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const catalog = SidebarCatalogSchema.parse({
      projects: [{ id: "p-1", name: "api-server", path: "/Users/dev/api-server" }],
      workspaces: [],
    });
    const sidebarState = SidebarStateSchema.parse({});
    const controller = {
      catalog,
      sidebarState,
      projected: projectSidebarView(catalog, sidebarState),
      isPinned: () => false,
      selectWorkspace: vi.fn(),
    } as unknown as SidebarSyncController;

    const onToggle = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    act(() =>
      root.render(
        <Sidebar
          controller={controller}
          autoReviewWorkspaces={new Set(["/Users/dev/api-server"])}
          onToggleWorkspaceAutoReview={onToggle}
        />,
      ),
    );

    const menuTrigger = host.querySelector<HTMLButtonElement>(
      '[aria-label="Project actions for api-server"]',
    )!;
    act(() => menuTrigger.click());

    const autoReviewBtn = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (el) => el.textContent?.includes("Auto-review permissions"),
    );
    expect(autoReviewBtn).toBeDefined();
    expect(autoReviewBtn!.textContent).toContain("ON");

    act(() => autoReviewBtn!.click());
    expect(onToggle).toHaveBeenCalledWith("/Users/dev/api-server");

    act(() => root.unmount());
  });
});
