---
title: "Build a plugin"
intro: "Add a read-only word counter to a private agent and check the result before you build a user interface."
order: 91
---

## Create a folder

Make a folder named `word-count`. In that folder, save this manifest as `gomsoon-plugin.json`. Keep the ID lowercase and use hyphens instead of spaces.

```json
{
  "id": "word-count",
  "name": "Word count",
  "description": "Count words separated by spaces.",
  "version": "1.0.0",
  "requirements": { "gomsoon": ">=0.1.0" }
}
```

## Add a tool

Save this as `daemon.ts` next to the manifest. Gomsoon compiles the entry and supplies Zod. The schema requires a string. Splitting on whitespace means punctuation stays attached to a word.

```ts
import type { PluginEntry } from "@gomsoon/plugin-sdk";
import { z } from "zod";

const register: PluginEntry = (app) => {
  app.tools.add({
    name: "count_words",
    description: "Count whitespace-separated words.",
    access: "read",
    input: z.object({ text: z.string() }),
    run: ({ text }) => ({ words: text.trim().split(/\s+/).filter(Boolean).length }),
  });
};
export default register;
```

## Try it

Install the folder under **Settings → Plugins** and enable it. Start a private chat with agent tools enabled. Ask “Use the word counter on red green blue.” Check the tool result for `{"words":3}`. An empty string should return zero.

If the tool is missing, check [plugin logs](/docs/cli-automation/) and reload the plugin. A read-only declaration describes the tool to Gomsoon. It does not sandbox the plugin process.
