import { SidebarCatalogSchema, SidebarStateSchema, projectSidebarView } from "@gomsoon/protocol";
import { describe, expect, it } from "vitest";
import {
  buildPinTogglePatch,
  buildReorderProjectsPatch,
  buildReorderPinnedPatch,
  buildReorderProjectWorkspacesPatch,
  buildSortChangePatch,
  buildVisibilityTogglePatch,
  computeEffectiveSidebarState,
  formatRelativeAge,
  resolveDaemonEndpoints,
} from "./sidebarActions.js";

describe("@gomsoon/web sidebar actions", () => {
  it("builds project reorder patches while preserving hidden projects and skipping no-op moves", () => {
    const state = SidebarStateSchema.parse({
      projectOrder: ["p1", "p-hidden", "p2", "p3"],
    });
    expect(buildReorderProjectsPatch(state, ["p1", "p2", "p3"])).toBeNull();
    expect(buildReorderProjectsPatch(state, ["p3", "p1", "p2"])).toEqual({
      projectOrder: ["p3", "p1", "p2", "p-hidden"],
    });
  });

  it("builds pinned and per-project workspace reorder patches while preserving hidden items", () => {
    const state = SidebarStateSchema.parse({
      pinnedWorkspaceIds: ["w1", "w-arch-pin", "w2"],
      workspaceOrderByProject: {
        p1: ["w3", "w-arch", "w4"],
      },
    });
    expect(buildReorderPinnedPatch(state, ["w2", "w1"])).toEqual({
      pinnedWorkspaceIds: ["w2", "w1", "w-arch-pin"],
    });
    expect(buildReorderProjectWorkspacesPatch(state, "p1", ["w4", "w3"])).toEqual({
      workspaceOrderByProject: { p1: ["w4", "w3", "w-arch"] },
    });
    expect(buildReorderProjectWorkspacesPatch(state, "p1", ["w3", "w4"])).toBeNull();
  });

  it("toggles pin state by prepending newly pinned IDs and removing unpinned IDs", () => {
    const state = SidebarStateSchema.parse({
      pinnedWorkspaceIds: ["w1", "w2"],
    });
    expect(buildPinTogglePatch(state, "w3")).toEqual({
      pinnedWorkspaceIds: ["w3", "w1", "w2"],
    });
    expect(buildPinTogglePatch(state, "w1")).toEqual({
      pinnedWorkspaceIds: ["w2"],
    });
  });

  it("seeds workspaceOrderByProject from visible order when switching to manual sort", () => {
    const catalog = SidebarCatalogSchema.parse({
      projects: [{ id: "p1", name: "gomsoon" }],
      workspaces: [
        {
          id: "w-older",
          projectId: "p1",
          name: "Older",
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
        {
          id: "w-newer",
          projectId: "p1",
          name: "Newer",
          createdAt: "2026-12-22T00:00:00.000Z",
          updatedAt: "2026-12-22T00:00:00.000Z",
        },
        {
          id: "w-archived",
          projectId: "p1",
          name: "Archived",
          archived: true,
          createdAt: "2026-12-19T00:00:00.000Z",
          updatedAt: "2026-12-19T00:00:00.000Z",
        },
      ],
    });
    const state = SidebarStateSchema.parse({
      workspaceSort: "updated",
      workspaceOrderByProject: { p1: ["w-archived", "w-older", "w-newer"] },
      visibility: { showArchived: false, showEmptyProjects: true, compactMode: false },
    });
    const projected = projectSidebarView(catalog, state);

    const manualPatch = buildSortChangePatch(state, "manual", projected);
    expect(manualPatch).toEqual({
      workspaceSort: "manual",
      workspaceOrderByProject: {
        p1: ["w-newer", "w-older", "w-archived"],
      },
    });

    expect(buildSortChangePatch(state, "created", projected)).toEqual({
      workspaceSort: "created",
    });

    const repoPatch = buildSortChangePatch(
      SidebarStateSchema.parse({
        workspaceSort: "updated",
        workspaceOrderByProject: { "repo:gomsoon": ["w-archived", "w-older", "w-newer"] },
      }),
      "manual",
      projected,
      { "repo:gomsoon": ["w-newer", "w-older"] },
    );
    expect(repoPatch).toEqual({
      workspaceSort: "manual",
      workspaceOrderByProject: {
        p1: ["w-newer", "w-older"],
        "repo:gomsoon": ["w-newer", "w-older", "w-archived"],
      },
    });
  });

  it("builds minimal single-key visibility toggle patches", () => {
    const state = SidebarStateSchema.parse({
      visibility: { showArchived: false, showEmptyProjects: true, compactMode: false },
    });
    expect(buildVisibilityTogglePatch(state, "compactMode")).toEqual({
      visibility: { compactMode: true },
    });
    expect(buildVisibilityTogglePatch(state, "showEmptyProjects")).toEqual({
      visibility: { showEmptyProjects: false },
    });
  });

  it("resolves HTTP and WebSocket daemon URLs cleanly including Electron file:// and subpaths", () => {
    expect(resolveDaemonEndpoints("http://127.0.0.1:7420/")).toEqual({
      httpBase: "http://127.0.0.1:7420",
      wsUrl: "ws://127.0.0.1:7420/ws",
    });
    expect(resolveDaemonEndpoints("https://daemon.example.com/gomsoon/")).toEqual({
      httpBase: "https://daemon.example.com/gomsoon",
      wsUrl: "wss://daemon.example.com/gomsoon/ws",
    });
    expect(resolveDaemonEndpoints("not a valid url")).toEqual({
      httpBase: "http://127.0.0.1:7420",
      wsUrl: "ws://127.0.0.1:7420/ws",
    });
    expect(
      resolveDaemonEndpoints(undefined, { protocol: "file:", host: "", search: "" }),
    ).toEqual({
      httpBase: "http://127.0.0.1:7420",
      wsUrl: "ws://127.0.0.1:7420/ws",
    });
  });

  it("formats relative workspace ages concisely", () => {
    const now = Date.parse("2026-12-22T10:00:00.000Z");
    expect(formatRelativeAge("2026-12-22T09:59:40.000Z", now)).toBe("now");
    expect(formatRelativeAge("2026-12-22T09:55:00.000Z", now)).toBe("5m");
    expect(formatRelativeAge("2026-12-22T07:00:00.000Z", now)).toBe("3h");
    expect(formatRelativeAge("2026-12-20T10:00:00.000Z", now)).toBe("2d");
  });

  it("layers pending optimistic patches over authoritative server state without inflating server version", () => {
    const serverV5 = SidebarStateSchema.parse({
      version: 5,
      projectOrder: ["p2", "p1"],
      visibility: { showArchived: true, showEmptyProjects: true, compactMode: false },
    });
    const effective = computeEffectiveSidebarState(serverV5, [
      { id: 1, patch: { visibility: { compactMode: true } } },
      { id: 2, patch: { pinnedWorkspaceIds: ["w1"] } },
    ]);
    expect(effective.version).toBe(5);
    expect(effective.projectOrder).toEqual(["p2", "p1"]);
    expect(effective.pinnedWorkspaceIds).toEqual(["w1"]);
    expect(effective.visibility).toEqual({
      showArchived: true,
      showEmptyProjects: true,
      compactMode: true,
    });
  });
});

it("syncs Recents independently of projects, including manual order, pins and archives", () => {
  const first = "2026-12-01T00:00:00Z";
  const last = "2026-12-02T00:00:00Z";
  const row = { name: "Chat", projectId: null, createdAt: first, updatedAt: last };
  const catalog = SidebarCatalogSchema.parse({
    projects: [{ id: "repo", name: "Repo" }],
    workspaces: [
      { ...row, id: "a" }, { ...row, id: "b", createdAt: last, updatedAt: first },
      { ...row, id: "c", archived: true }, { ...row, id: "p", projectId: "repo" },
    ],
  });
  const state = SidebarStateSchema.parse({});
  const desktop = projectSidebarView(catalog, state);
  expect(desktop.recents.workspaces.map(w => w.id)).toEqual(["a", "b"]);
  expect(desktop.projectGroups[0]?.workspaces.map(w => w.id)).toEqual(["p"]);
  const created = projectSidebarView(catalog, { ...state, workspaceSort: "created" });
  expect(created.recents.workspaces.map(w => w.id)).toEqual(["b", "a"]);
  const manual = buildSortChangePatch(state, "manual", created);
  const phone = SidebarStateSchema.parse(JSON.parse(JSON.stringify({ ...state, ...manual })));
  expect(projectSidebarView(catalog, phone).recents.workspaces.map(w => w.id)).toEqual(["b", "a"]);
  const shown = projectSidebarView({ ...catalog, projects: [] }, {
    ...phone, pinnedWorkspaceIds: ["a"], visibility: { ...phone.visibility, showArchived: true },
  });
  expect(shown.pinnedWorkspaces.map(w => w.id)).toEqual(["a"]);
  expect(shown.recents.workspaces.map(w => w.id)).toEqual(["b", "a", "c"]);
});
