// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { createVisits, stepChat } from "./navigation";

it("binds the four Mac desktop actions and respects overrides and text selection", async () => {
  vi.stubGlobal("gomsoonDesktop", {});
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  try {
    const { APP_SHORTCUTS, shortcuts } = await import("./app");
    const hit = (code: string, key: string, shiftKey = false) =>
      shortcuts.match(APP_SHORTCUTS, new KeyboardEvent("keydown", { code, key, metaKey: true, shiftKey }), false)?.id;
    expect(hit("BracketLeft", "[")).toBe("app.back");
    expect(hit("BracketRight", "]")).toBe("app.forward");
    expect(hit("BracketLeft", "{", true)).toBe("app.previousChat");
    expect(hit("BracketRight", "}", true)).toBe("app.nextChat");
    expect(hit("ArrowLeft", "ArrowLeft", true)).toBeUndefined();
    shortcuts.set("app.back", "Mod+J");
    expect(hit("BracketLeft", "[")).toBeUndefined();
    expect(hit("KeyJ", "j")).toBe("app.back");
    shortcuts.set("app.back", null);
  } finally {
    platform.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("restores settings between chats, ignores repeats and drops forward history after a new visit", () => {
  const history = createVisits();
  const a = { view: "workspace", id: "a" } as const;
  const b = { view: "workspace", id: "b" } as const;
  const settings = { view: "settings", target: null } as const;
  history.visit(a);
  history.visit(settings);
  history.visit(b);
  history.visit({ ...b });
  expect(history.move(-1)).toEqual(settings);
  history.visit(settings);
  expect(history.move(-1)).toEqual(a);
  expect(history.move(-1)).toBeUndefined();
  expect(history.move(1)).toEqual(settings);
  history.visit({ view: "schedules" });
  expect(history.move(1)).toBeUndefined();
  expect(history.move(-1)).toEqual(settings);
});

it("steps over headings and folded projects in rendered order, wraps and scrolls", () => {
  document.body.innerHTML = '<aside class="sb-aside"><button data-sidebar-chat="pin"></button><h2>Folded</h2><button data-sidebar-chat="c"></button><button data-sidebar-chat="recent"></button></aside>';
  const opened: string[] = [];
  const scroll = vi.fn();
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-sidebar-chat]")) {
    button.onclick = () => { opened.push(button.dataset.sidebarChat!); };
    button.scrollIntoView = scroll;
  }
  stepChat("pin", 1);
  stepChat("recent", 1);
  stepChat("pin", -1);
  expect(opened).toEqual(["c", "pin", "recent"]);
  expect(scroll).toHaveBeenCalledTimes(3);
});

it("continues past a second occurrence of a pinned chat", () => {
  document.body.innerHTML = '<aside class="sb-aside">' + ["a","b","a","c"].map(id =>
    '<button data-sidebar-chat="' + id + '"></button>').join("") + '</aside>';
  const opened: string[] = [];
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-sidebar-chat]")) {
    button.onclick = () => { opened.push(button.dataset.sidebarChat!); };
    button.scrollIntoView = vi.fn();
  }
  const row = stepChat("b", 1);
  stepChat("a", 1, row);
  expect(opened).toEqual(["a", "c"]);
});
