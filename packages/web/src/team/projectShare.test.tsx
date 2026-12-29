// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SidebarCatalogSchema, SidebarStateSchema, projectSidebarView } from "@gomsoon/protocol";
import { Sidebar } from "../sidebar/Sidebar";
import type { SidebarSyncController } from "../sidebar/useDaemonSidebarSync";
import { useTeam } from "./SharePanel";

const projects = [
  { id: "one", name: "First", path: "/first" },
  { id: "two", name: "Second", path: "/second" },
];
const catalog = SidebarCatalogSchema.parse({ projects, workspaces: [] });
const sidebarState = SidebarStateSchema.parse({});
const controller = {
  catalog, sidebarState, projected: projectSidebarView(catalog, sidebarState), connectionStatus: "connected",
} as SidebarSyncController;

function View({ repo }: { repo: boolean }) {
  const team = useTeam(projects, projects[0]!, true);
  const places = repo ? new Map([["two", { managed: false, git: {
    repositoryId: "repo:second", repository: "Second", branch: "main", root: true, linked: false,
  } }]]) : undefined;
  return <>
    <Sidebar controller={controller} places={places} shareActions={team.shareActions} onNewChatInProject={() => {}} />
    <div id="header">{team.trigger}</div>
    {team.panel}
  </>;
}

it.each([false, true])("reviews the clicked project without sharing it (repository: %s)", async (repo) => {
  const call = vi.fn(async ({ op }: { op: string }) => ({
    ok: true, value: op === "status" ? { configured: true, owned: [], shares: [], ordinary: true } : [],
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("gomsoonDesktop", { team: { call, onUpdate: () => () => {} } });
  HTMLDialogElement.prototype.showModal = vi.fn();
  HTMLDialogElement.prototype.close = vi.fn();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<View repo={repo} />));
    expect(host.querySelector("#header")?.textContent).toBe("Team");
    const button = host.querySelector<HTMLButtonElement>('[aria-label="Project actions for Second"]')!;
    act(() => {
      if (repo) button.click();
      else button.closest(".sb-project-header")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    });
    const items = host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    expect(Array.from(items, item => item.textContent).slice(0, 2)).toEqual(["New chat", "Share…"]);
    await act(async () => items[1]!.click());
    expect(host.querySelector("#team-title")?.textContent).toBe("Share Second");
    expect(call.mock.calls.filter(([request]) => request.op === "owner.request")).toEqual([
      [expect.objectContaining({ message: expect.objectContaining({ body: { op: "preview", project: "two" } }) })],
    ]);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
