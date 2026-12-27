import type { MenuItemConstructorOptions } from "electron";

export const APP_DISPLAY_NAME = "Gomsoon";
export const RESTART_ACCELERATOR = "Alt+Command+R";

export interface MacAppMenuOptions {
  onRestart: () => void;
}

/**
 * macOS application menu using the display name "Gomsoon" instead of package.json's
 * "@gomsoon/desktop", while keeping the standard File, Edit, View, and Window menus
 * and adding Restart Gomsoon above Quit.
 */
export function buildMacMenuTemplate({ onRestart }: MacAppMenuOptions): MenuItemConstructorOptions[] {
  return [
    {
      label: APP_DISPLAY_NAME,
      submenu: [
        { role: "about", label: `About ${APP_DISPLAY_NAME}` },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide", label: `Hide ${APP_DISPLAY_NAME}` },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        {
          label: `Restart ${APP_DISPLAY_NAME}`,
          accelerator: RESTART_ACCELERATOR,
          click: () => {
            onRestart();
          },
        },
        { role: "quit", label: `Quit ${APP_DISPLAY_NAME}` },
      ],
    },
    { role: "fileMenu" },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ];
}
