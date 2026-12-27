import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import { APP_DISPLAY_NAME, buildMacMenuTemplate, RESTART_ACCELERATOR } from "./app-menu.js";

describe("buildMacMenuTemplate", () => {
  it("uses Gomsoon for every app menu item and keeps the standard macOS menus", () => {
    const onRestart = vi.fn();
    const template = buildMacMenuTemplate({ onRestart });

    expect(template.map((item) => item.label ?? item.role)).toEqual([
      APP_DISPLAY_NAME,
      "fileMenu",
      "editMenu",
      "viewMenu",
      "windowMenu",
    ]);

    const appSubmenu = template[0]!.submenu as MenuItemConstructorOptions[];
    expect(appSubmenu.map((item) => item.label ?? item.role ?? item.type)).toEqual([
      "About Gomsoon",
      "separator",
      "services",
      "separator",
      "Hide Gomsoon",
      "hideOthers",
      "unhide",
      "separator",
      "Restart Gomsoon",
      "Quit Gomsoon",
    ]);
    expect(JSON.stringify(template)).not.toContain("@gomsoon/desktop");
  });

  it("places Restart Gomsoon with Alt+Command+R above Quit and invokes onRestart", () => {
    const onRestart = vi.fn();
    const template = buildMacMenuTemplate({ onRestart });
    const appSubmenu = template[0]!.submenu as MenuItemConstructorOptions[];

    const restartIndex = appSubmenu.findIndex((item) => item.label === "Restart Gomsoon");
    const quitIndex = appSubmenu.findIndex((item) => item.role === "quit");
    expect(restartIndex).toBeGreaterThan(-1);
    expect(restartIndex).toBe(quitIndex - 1);

    const restartItem = appSubmenu[restartIndex]!;
    expect(restartItem.accelerator).toBe(RESTART_ACCELERATOR);
    restartItem.click?.({} as never, undefined, {} as never);
    expect(onRestart).toHaveBeenCalledOnce();
  });
});
