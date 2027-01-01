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

function Navigation({ owner }: { owner: boolean }) {
  const team = useTeam(projects, null, true);
  const local = owner ? catalog : SidebarCatalogSchema.parse({ projects: [], workspaces: [] });
  return <>
    <Sidebar controller={{ ...controller, catalog: local, projected: projectSidebarView(local, sidebarState) }}
      teamNavigation={team.navigation} onNewChatInProject={() => { throw Error("personal chat"); }} />
    {team.chat}
  </>;
}

it.each([true, false])("opens the exact shared conversation or a blank draft (owner: %s)", async owner => {
  const cursors: number[] = [];
  const listeners = new Set<(event: unknown) => void>();
  const events: { type: string; share: string; seq: number; body: object }[] = [
    { of: "share", state: "active", name: "First" },
    { of: "tree", tree: "main", name: "Main", state: "active" },
    { of: "tree", tree: "fix", name: "Fix", state: "active" },
    { of: "chat", tree: "main", chat: "one", title: "Original" },
    { of: "chat", tree: "fix", chat: "two", title: "Other branch" },
  ].map((body, i) => ({ type: body.of === "chat" ? "chat" : "state", body, share: "demo", seq: i + 1 }));
  const call = vi.fn(async ({ op, message, ...args }) => {
    if (op === "status") return { ok: true, value: { configured: true,
      owned: owner ? [{ share: "demo", project: "one" }] : [],
      shares: owner ? [] : [{ share: "demo", connected: true }] } };
    if (op === "replay") for (const event of events)
      listeners.forEach(fn => fn({ type: "message", share: "demo", message: event }));
    const { request, action, body } = message ?? args;
    if (!action) return { ok: true, value: [] };
    const reply = (type: string, data: object) => ({ version: 1, type, body: data, share: "demo", request });
    if (body.of === "events") {
      cursors.push(body.after);
      return { ok: true, value: [...events.slice(body.after), reply("accepted", {})] };
    }
    const answer = action === "aiAccess" ? reply("aiAccess", { member: "sam", allowed: false, catalogs: [] })
      : reply("context", { member: "sam", latest: events.length });
    return { ok: true, value: owner ? [answer] : answer };
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("gomsoonDesktop", { team: { call, onUpdate: (fn: (event: unknown) => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  } } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Navigation owner={owner} />));
    expect(host.querySelectorAll('section[aria-label="First"]')).toHaveLength(1);
    expect(host.textContent).not.toContain("No projects yet");
    const click = async (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
    await click(".sb-project-toggle");
    expect(host.textContent).not.toContain("Other branch");
    await click(".sb-project-toggle");
    await click(".sb-row-main");
    const selected = (label: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)?.value;
    expect(selected("Worktree")).toBe("fix");
    expect(selected("Team chat")).toBe("two");
    if (owner) expect(cursors).toEqual([0]);
    expect(host.querySelector('[aria-current=page] .sb-row-title')?.textContent).toBe("Other branch");
    const update = (body: object, seq: number) => act(() => {
      const message = { type: "state", share: "demo", body, seq };
      events.push(message);
      listeners.forEach(fn => fn({ type: owner ? "owner" : "message", share: "demo", message }));
    });
    update({ of: "run", run: "task", chat: "two", state: "running" }, 6);
    expect(host.querySelector('[aria-current=page]')?.textContent).toContain("Running");
    update({ of: "run", run: "task", chat: "two", state: "completed" }, 7);
    expect(host.querySelector('[aria-current=page]')?.textContent).toContain("Idle");
    await click('[aria-label="New team chat in First"]');
    expect(selected("Team chat")).toBe("");
    expect(host.textContent).toContain("Read only");
    expect(host.querySelector("textarea")).toBeNull();
    if (owner) {
      expect(cursors).toEqual([0]);
      // The host recorded another event without broadcasting it to this window.
      events.push(
        { type: "chat", share: "demo", seq: 8,
          body: { of: "chat", tree: "fix", chat: "two", title: "Updated title" } },
      );
      await click(".sb-row-main");
      expect(selected("Team chat")).toBe("two");
      expect(host.querySelector("select[aria-label='Team chat']")?.textContent).toContain("Updated title");
      expect(host.querySelector('[aria-current=page] .sb-row-title')?.textContent).toBe("Updated title");
      expect(cursors).toEqual([0, 7]);
    }
    update({ of: "share", state: "ended" }, owner ? 9 : 8);
    expect(host.querySelector('[aria-label="New team chat in First"]')).toBeNull();
    expect(host.querySelector('[aria-label="Team chat"]')).toBeNull();
    expect(call.mock.calls.every(([input]) => !["run", "send"].includes(input.message?.action ?? input.action))).toBe(true);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
