import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SidebarCatalogSchema, SidebarStateSchema, projectSidebarView } from "@gomsoon/protocol";
import { UsageProvider } from "../usage/Usage";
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

it("keeps usage above the scrollable projects and chats", () => {
  const html = renderToStaticMarkup(
    <UsageProvider host="test" connected={false}>
      <Sidebar controller={makeController([])} />
    </UsageProvider>,
  );
  const [fixed, scroll] = html.split('class="sb-scroll"');
  expect(fixed).toContain('class="usage-strip"');
  expect(scroll).toContain(">Projects<");
});

describe("Repository session list", () => {
  it("lists every chat directly, including duplicate titles, without empty checkout rows", () => {
    const html = renderToStaticMarkup(<Sidebar {...repositoryFixture()} />);
    const repo = html.split('<section aria-label="gomsoon"')[1]!.split("</section>")[0]!;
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
    const repo = html.split('<section aria-label="gomsoon"')[1]!.split("</section>")[0]!;
    expect(repo.match(/No chats/g)).toHaveLength(1);
  });

  it("sorts chats across all checkouts of a repository by last updated, created, and manual order", () => {
    const controller = makeController([]);
    const catalog = SidebarCatalogSchema.parse({
      projects: [
        { id: "p-main", name: "gomsoon", path: "/repos/gomsoon" },
        { id: "p-wt1", name: "wt-1", path: "/repos/wt-1" },
        { id: "p-wt2", name: "wt-2", path: "/repos/wt-2" },
      ],
      workspaces: [
        {
          id: "w-main",
          projectId: "p-main",
          name: "Main chat",
          createdAt: "2026-12-26T04:00:00Z",
          updatedAt: "2026-12-26T02:00:00Z",
        },
        {
          id: "w-wt1-new",
          projectId: "p-wt1",
          name: "WT1 newest",
          createdAt: "2026-12-26T01:00:00Z",
          updatedAt: "2026-12-26T05:00:00Z",
        },
        {
          id: "w-wt1-old",
          projectId: "p-wt1",
          name: "WT1 oldest",
          createdAt: "2026-12-26T02:00:00Z",
          updatedAt: "2026-12-26T01:00:00Z",
        },
        {
          id: "w-wt2-mid",
          projectId: "p-wt2",
          name: "WT2 middle",
          createdAt: "2026-12-26T03:00:00Z",
          updatedAt: "2026-12-26T03:00:00Z",
        },
      ],
    });
    const places = new Map<string, GitPlace>(
      catalog.projects.map((project) => {
        const linked = project.id !== "p-main";
        return [
          project.id,
          {
            managed: linked,
            git: {
              repositoryId: "repo:gomsoon",
              repository: "gomsoon",
              branch: linked ? project.name : "main",
              root: true,
              linked,
            },
          },
        ];
      }),
    );

    const titlesFor = (sidebarState: ReturnType<typeof SidebarStateSchema.parse>) => {
      const projected = projectSidebarView(catalog, sidebarState);
      const html = renderToStaticMarkup(
        <Sidebar controller={{ ...controller, catalog, sidebarState, projected }} places={places} />,
      );
      const repo = html.split('<section aria-label="gomsoon"')[1]!.split("</section>")[0]!;
      return [...repo.matchAll(/class="sb-row-title">([^<]+)</g)].map((m) => m[1]);
    };

    expect(titlesFor(SidebarStateSchema.parse({ workspaceSort: "updated" }))).toEqual([
      "WT1 newest",
      "WT2 middle",
      "Main chat",
      "WT1 oldest",
    ]);

    expect(titlesFor(SidebarStateSchema.parse({ workspaceSort: "created" }))).toEqual([
      "Main chat",
      "WT2 middle",
      "WT1 oldest",
      "WT1 newest",
    ]);

    expect(
      titlesFor(
        SidebarStateSchema.parse({
          workspaceSort: "manual",
          workspaceOrderByProject: {
            "repo:repo:gomsoon": ["w-wt2-mid", "w-main", "w-wt1-old", "w-wt1-new"],
          },
        }),
      ),
    ).toEqual(["WT2 middle", "Main chat", "WT1 oldest", "WT1 newest"]);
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
    ["active", "Running"], ["waiting", "Quota wait"], ["needs_input", "Needs you"],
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

it("offers entire projects as drop targets without inserting a move panel", () => {
  const html = renderToStaticMarkup(<Sidebar controller={makeController(["w-proj"])} onMoveChat={() => {}} />);
  expect(html).toContain('<section aria-label="website" data-chat-project="p-site">');
  expect(html).toContain('data-chat-project=""');
  expect(html).toContain('data-chat-pin="true"');
  expect(html).not.toContain("Drop here to pin");
  expect(html).not.toContain('aria-label="Move chat"');
});

it("targets the main checkout once for a grouped repository", () => {
  const html = renderToStaticMarkup(<Sidebar {...repositoryFixture()} onMoveChat={() => {}} />);
  expect(html).toContain('<section aria-label="gomsoon" data-chat-project="p-gomsoon">');
  expect(html).not.toContain('data-chat-project="p-site"');
});
