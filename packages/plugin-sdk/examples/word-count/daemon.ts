/** Gives agents `count_words`, and tells its own screen what it counted last. */
import type { PluginEntry } from "@gomsoon/plugin-sdk";
import { z } from "zod";

export default ((gomsoon) => {
  gomsoon.tools.add({
    name: "count_words",
    description: "Counts the words in a text.",
    access: "read",
    input: z.object({ text: z.string().describe("The text to count") }),
    async run({ text }) {
      const words = text.split(/\s+/).filter(Boolean).length;
      await gomsoon.storage.set("last", { words });
      gomsoon.publish("counted", { words });
      return { words };
    },
  });

  gomsoon.requests.handle("last", () => gomsoon.storage.get("last"));
}) satisfies PluginEntry;
