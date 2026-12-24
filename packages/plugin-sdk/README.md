# Writing a Gomsoon plugin

A plugin is a folder with a manifest and a `daemon.ts`. It gives agents tools, answers requests
from its own screen, reacts to what agents and schedules do, and keeps its own data.

A plugin runs on your computer with your access to files, programs and the network. Only install
code you trust.

## The folder

`gomsoon-plugin.json`:

```json
{
  "id": "word-count",
  "name": "Word count",
  "description": "Gives agents a tool that counts the words in a text.",
  "version": "1.0.0",
  "requirements": { "gomsoon": ">=0.1.0" }
}
```

| Field | |
| --- | --- |
| `id` | Lower case letters, digits and hyphens. |
| `requirements.gomsoon` | A version range. A plugin that needs another version is not loaded, and Settings says why. |
| `name`, `description`, `version` | Shown in Settings. |
| `build` | Optional. Commands run after a GitHub download, each a list of words, without a shell: `[["npm", "ci"]]`. |

`daemon.ts` (or `daemon.js`) exports a function:

```ts
import type { PluginEntry } from "@gomsoon/plugin-sdk";
import { z } from "zod";

export default ((gomsoon) => {
  gomsoon.tools.add({
    name: "count_words",
    description: "Counts the words in a text.",
    access: "read",
    input: z.object({ text: z.string() }),
    run: ({ text }) => ({ words: text.split(/\s+/).filter(Boolean).length }),
  });
}) satisfies PluginEntry;
```

Gomsoon compiles the file and provides `zod`, so a plugin needs no install step for either. Other
packages have to be in the folder, for example in `node_modules` after a `build` command.

Full examples are in [`examples/`](examples).

## What `gomsoon` offers

| | |
| --- | --- |
| `tools.add` | A tool for agents. Add tools while the entry runs. |
| `requests.handle`, `publish` | For the plugin's own screen (screens in the app come later; see below). |
| `on` | `agent.turn.finished`, `agent.permission.requested`, `agent.permission.resolved`, `schedule.run.finished`. |
| `storage` | Named JSON documents, deleted when the plugin is removed. |
| `agents`, `workspaces`, `providers` | List them, add a workspace, start an agent. |
| `notify` | A notification on the Mac. A plugin can send a burst of 10, then one every 6 seconds. |

The types in [`src/index.ts`](src/index.ts) describe each call.

Until the app can show a plugin's screen, a request can be sent from the Mac itself. For the
`ask-over-socket` example:

```bash
curl -X POST http://127.0.0.1:7420/api/plugins/ask-over-socket/requests/questions
curl -X POST http://127.0.0.1:7420/api/plugins/ask-over-socket/requests/answer \
  -H 'content-type: application/json' -d '{"input":{"id":"<id from questions>","answer":"yes"}}'
```

A tool is `write` unless it says `access: "read"`. An agent in ask mode asks before a `write` tool,
and an agent in plan mode cannot call it. An agent a plugin starts uses the access mode the plugin
gives, `auto` by default.

The entry may return a function. It runs when the plugin is turned off, reloaded or removed, and has
two seconds; it can still use `storage` there. Await those saves: one that has not reached Gomsoon
when the two seconds end is lost. Then every process the plugin started is stopped,
including ones started with `detached: true`. A process that has left the plugin's process tree is
yours to stop: one that daemonized itself, or a detached one when the plugin crashes.

An error nothing catches, as one thrown in your own timer or socket handler, ends the plugin's
process, and the plugin stays stopped until you reload it. Catch errors in such handlers. A rejected
promise that nothing awaits is only logged.

## Files and packages

Gomsoon bundles the entry into one file in another folder, so `__dirname` and `import.meta.url` do
not point at the plugin. Read the plugin's files from `gomsoon.plugin.directory`. Load a package
that reads its own files from that folder:

```ts
import { createRequire } from "node:module";
import path from "node:path";

const own = createRequire(path.join(gomsoon.plugin.directory, "package.json"));
const pdf = own("some-package");
```

Packages with native code (`.node` files) are not supported: a signed release of the Mac app cannot
load them. `zod` is always Gomsoon's own, also for a package of yours that asks for another
version.

## Limits

- A tool's result, a saved document, a published payload or a call's argument: 4 MB.
- A request to the plugin: 1 MB.
- Calls into Gomsoon are never refused for being many. A few run at once and the rest wait;
  `storage` calls run one at a time, in the order you made them. Await them, or your own memory
  grows with what is waiting.
- At most 100 tools; a tool's description at most 4000 characters.
- A tool call or request: 10 minutes. The entry: 30 seconds.
- A plugin that does not answer for 30 seconds, as in an endless loop, is stopped.

## Installing and trying it

In the app, open Settings → Plugins → Add plugin and give a folder or a GitHub
`owner/repository`. From a terminal:

```bash
gomsoon plugin install /path/to/folder
gomsoon plugin reload word-count
gomsoon plugin logs word-count
```

`gomsoon` is in `~/.gomsoon/bin`. Installing from a terminal does not turn plugins on; do that in
Settings once.

A folder is used where it is: edit it, then reload. A GitHub plugin stays at the commit you
installed until you check for updates and accept the new one.

What the plugin prints is kept in memory and shown in Settings. It can hold whatever the plugin
prints, so do not print secrets.

## Versions

The SDK's version is the version of the contract in `src/index.ts`; this is 0.1.0. A new method or
event raises it, and so does a release that changes one. Set `requirements.gomsoon` to the first
Gomsoon version that has what the plugin uses.

The package is not published to npm. It holds only types, which are erased when the plugin is
compiled, so a plugin runs without it. For editor types, copy [`src/index.ts`](src/index.ts) into
your plugin folder as `gomsoon-plugin-sdk.ts`, run `npm install -D typescript zod @types/node`, and
add this `tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "es2022",
    "module": "nodenext",
    "strict": true,
    "noEmit": true,
    "types": ["node"],
    "paths": { "@gomsoon/plugin-sdk": ["./gomsoon-plugin-sdk.ts"] }
  },
  "include": ["*.ts"]
}
```
