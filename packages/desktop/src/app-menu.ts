import type { MenuItemConstructorOptions } from "electron";

export const APP_DISPLAY_NAME = "Gomsoon";
export const RESTART_ACCELERATOR = "Alt+Command+R";
export const QUIT_AND_STOP_ACCELERATOR = "Option+Command+Q";

export interface MacAppMenuOptions {
  onRestart: () => void;
  onQuitAndStopDaemon?: () => void;
}

/**
 * macOS application menu using the display name "Gomsoon" instead of package.json's
 * "@gomsoon/desktop", while keeping the standard File, Edit, View, and Window menus
 * and adding Restart Gomsoon and Quit and Stop Daemon around Quit.
 */
export function buildMacMenuTemplate({ onRestart, onQuitAndStopDaemon }: MacAppMenuOptions): MenuItemConstructorOptions[] {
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
        ...(onQuitAndStopDaemon
          ? [
              {
                label: "Quit and Stop Daemon",
                accelerator: QUIT_AND_STOP_ACCELERATOR,
                click: () => {
                  onQuitAndStopDaemon();
                },
              } satisfies MenuItemConstructorOptions,
            ]
          : []),
      ],
    },
    { role: "fileMenu" },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ];
}
