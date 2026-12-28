/** The shortcuts of this app: its own, then what the running plugins' commands suggest. */
import { useSyncExternalStore } from "react";
import type { Command } from "@gomsoon/plugin-sdk/app";
import { pluginRuntime } from "../plugins/app/instance.js";
import { message, type LoadedPlugin } from "../plugins/app/runtime.js";
import type { ScreenRef } from "../plugins/app/surfaces.js";
import { createShortcuts, isMacKeyboard, suggestedCombo, type Shortcut } from "./shortcuts.js";

const memory = new Map<string, string>();
export const shortcuts = createShortcuts(
  typeof localStorage !== "undefined"
    ? localStorage
    : { getItem: (key) => memory.get(key) ?? null, setItem: (key, value) => void memory.set(key, value) },
);

const own = (id: string, title: string, combo: string, yieldsToTerminal = false): Shortcut => ({
  id,
  title,
  group: "Gomsoon",
  combo,
  yieldsToTerminal,
});

export const macDesktop = "gomsoonDesktop" in globalThis && isMacKeyboard();

export const APP_SHORTCUTS: readonly Shortcut[] = [
  ...(macDesktop ? [
    own("app.back", "Go back", "Mod+[", true),
    own("app.forward", "Go forward", "Mod+]", true),
    own("app.previousChat", "Previous sidebar chat", "Mod+Shift+[", true),
    own("app.nextChat", "Next sidebar chat", "Mod+Shift+]", true),
  ] : []),
  own("app.sidebar", "Show or hide the sidebar", "Mod+B", true),
  own("app.doubleShift", "Search everywhere (double Shift)", "Double Shift", true),
  own("app.find", "Find in chat", "Mod+F", true),
  own("app.next", "Find next match", "Mod+G", true),
  own("app.prev", "Find previous match", "Mod+Shift+G", true),
  { ...own("app.commandCenter", "Open the command center", "Mod+K"), loose: true },
  { ...own("app.settings", "Open Settings", "Mod+,"), loose: true },
];

export interface PluginCommand extends Shortcut {
  command: Command;
}

/** In the order the plugins are installed, which settles who gets shared keys. */
export function pluginCommands(loaded: readonly LoadedPlugin[]): PluginCommand[] {
  return loaded.flatMap((plugin) =>
    plugin.commands.map((command) => ({
      id: `plugin:${plugin.id}/${command.id}`,
      title: command.title,
      group: plugin.name,
      combo: suggestedCombo(command.shortcut),
      yieldsToTerminal: true,
      command,
    })),
  );
}

/** The commands offered now: one for a screen only while that screen is open. */
export function offered(
  commands: readonly PluginCommand[],
  screen: ScreenRef | null,
): PluginCommand[] {
  return commands.filter(
    (entry) => !entry.command.screen || entry.id.startsWith(`plugin:${screen?.pluginId}/`) && entry.command.screen === screen?.screenId,
  );
}

/** By the plugin's own command, so that one loaded again starts afresh. */
const busy = new WeakSet<object>();

/** Runs it, unless its last run has not ended: a second press does not do the thing twice. */
export function runCommand(entry: PluginCommand): void {
  if (busy.has(entry.command)) return;
  busy.add(entry.command);
  Promise.resolve()
    .then(() => entry.command.run())
    .catch((error: unknown) => {
      console.error(error);
      pluginRuntime.toast(`${entry.group}: ${message(error)}`);
    })
    .finally(() => busy.delete(entry.command));
}

export function useShortcutOverrides() {
  return useSyncExternalStore(shortcuts.subscribe, shortcuts.overrides, shortcuts.overrides);
}
