// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SidebarCatalogSchema, type SidebarCatalog } from "@gomsoon/protocol";
import { useDaemonSidebarSync, type SidebarSyncController } from "./useDaemonSidebarSync";

const catalog = (name: string) => SidebarCatalogSchema.parse({
  projects: [],
  workspaces: [{
    id: "w1", projectId: null, name, createdAt: "2026-12-26T01:00:00Z", updatedAt: "2026-12-26T01:00:00Z",
  }],
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("WebSocket", class { addEventListener() {} removeEventListener() {} close() {} send() {} });
  vi.stubGlobal("fetch", () => new Promise(() => undefined));
});
afterEach(() => { vi.unstubAllGlobals(); });

it("gives the sidebar the same object until what it shows changes", () => {
  const seen: SidebarSyncController[] = [];
  function Harness({ chats }: { chats: SidebarCatalog }) {
    seen.push(useDaemonSidebarSync(undefined, chats));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const chats = catalog("Chat");
  act(() => root.render(<Harness chats={chats} />));
  const before = seen.at(-1);
  const renders = seen.length;
  act(() => root.render(<Harness chats={chats} />));
  expect(seen.length).toBeGreaterThan(renders);
  expect(seen.at(-1)).toBe(before);
  act(() => root.render(<Harness chats={catalog("Renamed")} />));
  expect(seen.at(-1)).not.toBe(before);
  expect(seen.at(-1)!.catalog.workspaces[0]!.name).toBe("Renamed");
  act(() => root.unmount());
});
