import { readdir } from "node:fs/promises";
import type { PluginEntry } from "@gomsoon/plugin-sdk";

export default ((gomsoon) => {
  gomsoon.providers.add({
    id: "folder-agent",
    version: 1,
    capabilities: { stream: true, permission: true, cancel: true },
    models: [{ id: "local", label: "Local file names" }],
    async run({ prompt, directory, signal, write, requestPermission }) {
      const match = prompt.match(/^find (.+)$/i)?.[1];
      write("Checking the workspace…\n");
      if (!await requestPermission("List files", { cwd: directory })) {
        if (!signal.aborted) write("Permission denied.");
        return;
      }
      signal.throwIfAborted();
      const names = await readdir(directory);
      signal.throwIfAborted();
      write("Contents of this folder:\n");
      for (const name of names) {
        if (!match || name.includes(match)) write(`- ${name}\n`);
      }
    },
  });
}) satisfies PluginEntry;
