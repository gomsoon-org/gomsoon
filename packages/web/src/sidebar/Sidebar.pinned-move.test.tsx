import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SidebarCatalogSchema, SidebarStateSchema, projectSidebarView } from "@gomsoon/protocol";
import { Sidebar } from "./Sidebar";
import { ChatDestinations, type useChatDestinations } from "./ChatDestinations";
import type { SidebarSyncController } from "./useDaemonSidebarSync";
import type { GitPlace } from "./repoBlocks";

function makeController(pinnedIds: string[]): SidebarSyncController {
  const catalog = SidebarCatalogSchema.parse({
    projects: [
      { id: "p-gomsoon", name: "gomsoon", path: "/repos/gomsoon" },
      { id: "p-site", name: "website", path: "/repos/website" },
    ],
    workspaces: [
      {
        id: "w-proj",
        projectId: "p-gomsoon",
        name: "Fix OAuth refresh",
        createdAt: "2026-12-26T01:00:00Z",
        updatedAt: "2026-12-26T02:00:00Z",
      },
      {
        id: "w-recent",
        projectId: null,
        name: "Draft launch email",
        createdAt: "2026-12-26T01:00:00Z",
        updatedAt: "2026-12-26T01:30:00Z",
      },
    ],
  });
  const sidebarState = SidebarStateSchema.parse({ pinnedWorkspaceIds: pinnedIds });
  const projected = projectSidebarView(catalog, sidebarState);
  return {
    catalog,
    sidebarState,
    projected,
    selectedWorkspaceId: "w-proj",
    connectionStatus: "connected",
    isSaving: false,
    errorMessage: null,
    announcement: "",
    selectWorkspace() {},
    isPinned: (id) => pinnedIds.includes(id),
    togglePin() {},
    reorderProjects() {},
    reorderPinned() {},
    reorderProjectWorkspaces() {},
    setWorkspaceSort() {},
    toggleVisibility() {},
    loadSampleCatalog: async () => {},
    reconnect() {},
    dismissError() {},
    applyExternalSidebarState() {},
  };
}

function repositoryFixture() {
  const controller = makeController([]);
  const { catalog, sidebarState } = controller;
  catalog.projects.push({ id: "empty", name: "empty", path: "/repos/empty" });
  catalog.workspaces.push(
    { ...catalog.workspaces[0]!, id: "second", projectId: "p-site" },
    { ...catalog.workspaces[0]!, id: "third", projectId: "p-site", name: "Review changes" },
  );
  const places = new Map<string, GitPlace>();
  for (const project of catalog.projects) {
    const linked = project.id !== "p-gomsoon";
    places.set(project.id, {
      managed: linked,
      git: { repositoryId: "repo:gomsoon", repository: "gomsoon", branch: linked ? project.name : "main", root: true, linked },
    });
  }
  return { controller: { ...controller, projected: projectSidebarView(catalog, sidebarState) }, places };
}

describe("Repository session list", () => {
  it("lists every chat directly, including duplicate titles, without empty checkout rows", () => {
    const html = renderToStaticMarkup(<Sidebar {...repositoryFixture()} />);
    const repo = html.split('<section aria-label="gomsoon">')[1]!.split("</section>")[0]!;
    expect(repo.match(/class="sb-row-title">Fix OAuth refresh/g)).toHaveLength(2);
    expect(repo).toContain("Review changes");
    expect(repo).toContain('title="gomsoon / website"');
    expect(repo).not.toMatch(/>main<|>website<|>empty<|No chats/);
  });

  it("shows a single empty state when all checkouts are empty", () => {
    const { controller, places } = repositoryFixture();
    controller.catalog.workspaces.length = 0;
    const projected = projectSidebarView(controller.catalog, controller.sidebarState);
    const html = renderToStaticMarkup(<Sidebar controller={{ ...controller, projected }} places={places} />);
    const repo = html.split('<section aria-label="gomsoon">')[1]!.split("</section>")[0]!;
    expect(repo.match(/No chats/g)).toHaveLength(1);
  });
});

describe("Pinned chat display and move destinations", () => {
  it("shows project/Recents membership in Pinned while keeping chats visible in their original lists", () => {
    const controller = makeController(["w-proj", "w-recent"]);
    const places = new Map<string, GitPlace>([
      [
        "p-gomsoon",
        {
          orderScopeId: "repo:gomsoon",
          managed: false,
          git: { repositoryId: "repo:gomsoon", repository: "gomsoon", branch: "main", root: true, linked: false },
        },
      ],
    ]);
    const html = renderToStaticMarkup(<Sidebar controller={controller} places={places} onMoveChat={() => {}} />);

    // Both chats appear in Pinned with their membership labels AND remain in their original sections.
    expect(html).toContain("gomsoon / main");
    expect(html).toContain('<span class="sb-row-meta">Recents</span>');
    expect(html.match(/Fix OAuth refresh/g)?.length).toBeGreaterThanOrEqual(2);
    expect(html.match(/Draft launch email/g)?.length).toBeGreaterThanOrEqual(2);
    expect(html).not.toContain("Chats are in Pinned");
  });

  it("enables the chat's own project/Recents as Unpin here when moving a pinned chat", () => {
    const controller = makeController(["w-proj"]);
    const pinnedChat = controller.catalog.workspaces[0]!;
    const unpinnedChat = controller.catalog.workspaces[1]!;
    const places = new Map<string, GitPlace>([
      [
        "p-gomsoon",
        {
          orderScopeId: "repo:gomsoon",
          managed: false,
          git: { repositoryId: "repo:gomsoon", repository: "gomsoon", branch: "main", root: true, linked: false },
        },
      ],
    ]);
    const stubMove = (chat: typeof pinnedChat) =>
      ({
        chat,
        panel: { current: null },
        pinDrop: { current: null },
        cancel() {},
        open() {},
        choose() {},
        start() {},
        end: () => false,
      }) as unknown as ReturnType<typeof useChatDestinations>;

    const pinnedHtml = renderToStaticMarkup(
      <ChatDestinations move={stubMove(pinnedChat)} controller={controller} places={places} />,
    );
    expect(pinnedHtml).toContain("Move &amp; unpin");
    expect(pinnedHtml).toContain("gomsoon / main · Unpin here");
    expect(pinnedHtml).not.toContain("disabled");

    const unpinnedHtml = renderToStaticMarkup(
      <ChatDestinations move={stubMove(unpinnedChat)} controller={controller} places={places} />,
    );
    expect(unpinnedHtml).toContain("Move “Draft launch email” to");
    expect(unpinnedHtml).toContain("Recents · Current");
    expect(unpinnedHtml).toContain("disabled");
  });
});

it("renders the same right-hand status in Pinned and Projects", () => {
  const controller = makeController(["w-proj"]);
  const chat = controller.catalog.workspaces[0]!;
  for (const [status, label] of [
    ["active", "Running"], ["waiting", "Waiting"], ["needs_input", "Needs you"],
    ["failed", "Failed"], ["done", "Done"], ["idle", "Idle"],
  ] as const) {
    chat.status = status;
    controller.projected = projectSidebarView(controller.catalog, controller.sidebarState);
    const html = renderToStaticMarkup(<Sidebar controller={controller} />);
    expect(html.split(`</span>${label}</span>`).length - 1).toBeGreaterThanOrEqual(2);
    expect(html).not.toContain("sb-age");
  }
});

it("keeps Archived above settings and swaps out both active lists", () => {
  const controller = makeController(["w-proj"]);
  const render = (open: boolean) => renderToStaticMarkup(
    <Sidebar controller={controller} onToggleArchive={() => {}}
      archivePanel={open ? <nav>Archived tasks</nav> : undefined} />,
  );
  for (const html of [render(false), render(true)]) {
    expect(html.indexOf("sb-archive-link")).toBeGreaterThan(0);
    expect(html.indexOf("sb-archive-link")).toBeLessThan(html.indexOf("sb-footer"));
  }
  expect(render(false)).toContain("Fix OAuth refresh");
  expect(render(true)).not.toContain("Fix OAuth refresh");
  expect(render(true)).toContain("Archived tasks");
});

it("offers the desktop archive shortcut for project and recent chats and leaves it off the phone", () => {
  const controller = makeController([]);
  const props = { controller, onArchiveChat() {} };
  const desktop = renderToStaticMarkup(<Sidebar {...props} />);
  expect(desktop).toContain('aria-label="Archive Fix OAuth refresh"');
  expect(desktop).toContain('aria-label="Archive Draft launch email"');
  expect(renderToStaticMarkup(<Sidebar {...props} mobileOpen />)).not.toContain("sb-archive-btn");
});
