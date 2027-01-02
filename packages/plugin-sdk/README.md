# Writing a Gomsoon plugin

A plugin is a folder with a manifest and a `daemon.ts`. It gives agents tools, answers requests
from its own screen, reacts to what agents and schedules do, and keeps its own data. With an
`app.tsx` it also adds that screen to the app, and cards, controls and commands.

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

## Coding agents without ACP

Install [folder-agent](examples/folder-agent) as a folder on the host, turn it on, then choose
`folder-agent` in a new desktop or paired phone chat. Send `list`, approve the directory read,
then try `find ts` in the same chat. The example runs locally and needs no API key.

In your entry, call `gomsoon.providers.add` once per provider. Contract version 1 requires
`version: 1`, an `id` of 1–64 lowercase letters, digits or hyphens starting with a letter or
digit, and `capabilities: { stream: true, permission: true, cancel: true }`. Optionally list
`models` as objects with an `id` and `label`. An invalid contract or duplicate ID fails startup.
Use a unique ID. The host reserves it for the plugin ID and original folder path or GitHub
repository even after removal, so another source cannot take over the chat.

Implement `async run(turn)`. Each invocation gets the current text prompt, working directory
(`directory`), optional model ID, and stable `sessionId`. Use that ID to resume your own agent's
conversation. Gomsoon retains the visible transcript. Plugin storage survives restart but is
deleted on removal. Concurrent chats can share one plugin process.

- Call `turn.write(text)` for each reply fragment. Return when done or throw a safe error.
- Version 1 uses ask mode. Before a change, await `turn.requestPermission(tool, input)` with
  a short tool name (1–128 characters) and a JSON object describing the action. Proceed only
  on true. The plugin must enforce the answer.
- On `turn.signal` abort, stop your work, including any subprocess, and return. If cleanup
  exceeds the two-second stop window, the host stops the whole plugin, including other turns. Disabling,
  reloading, removing or losing the plugin ends its active turns. Re-enable or reinstall
  from the same source to send another message.

The host sends no managed account credentials or other providers' configuration in a turn.
Build commands and plugin code inherit the daemon environment, including any secrets already
exported there. Install trusted code only.

## What `gomsoon` offers

| | |
| --- | --- |
| `tools.add` | A tool for agents. Add tools while the entry runs. |
| `requests.handle`, `publish` | For the plugin's `app.tsx`, see below. |
| `on` | `agent.turn.finished`, `agent.permission.requested`, `agent.permission.resolved`, `schedule.run.finished`. |
| `hooks` | Timeout-guarded intercept hooks (`beforePromptSend`, `beforePermissionPrompt`, `beforeToolDisplay`), run in install order with a 2-second per-plugin timeout. `beforePromptSend` may modify or block a prompt (fails open on timeout/error); `beforePermissionPrompt` may deny or attach warning notes but never auto-approve (fails safe to asking the user); `beforeToolDisplay` adjusts tool display metadata (fails open). |
| `storage` | Named JSON documents, deleted when the plugin is removed. |
| `agents`, `workspaces`, `providers` | List them, add a workspace, start an agent. |
| `agents.note` | Leaves one line in a chat, such as what was answered. The agent does not see it. A later note with the same `key` replaces it. Up to 500 characters, and 100 lines per plugin in a chat. |
| `notify` | A notification on the Mac. A plugin can send a burst of 10, then one every 6 seconds. |

The types in [`src/index.ts`](src/index.ts) describe each call.

A request can also be sent from the Mac itself, which is how the `ask-over-socket` example, a
plugin without an `app.tsx`, is tried:

```bash
curl -X POST http://127.0.0.1:7420/api/plugins/ask-over-socket/requests/questions
curl -X POST http://127.0.0.1:7420/api/plugins/ask-over-socket/requests/answer \
  -H 'content-type: application/json' -d '{"input":{"id":"<id from questions>","answer":"yes"}}'
```

A tool is `write` unless it says `access: "read"`. Gomsoon asks before a `write` tool in ask and
edits mode, in every Codex mode but full, and in Antigravity's review mode. An agent in plan mode
cannot call it. An agent a plugin starts uses the access mode the plugin gives, by default the one
the provider starts in.

The entry may return a function. It runs when the plugin is turned off, reloaded or removed, and has
two seconds; it can still use `storage` there. Await those saves: one that has not reached Gomsoon
when the two seconds end is lost. Then every process the plugin started is stopped,
including ones started with `detached: true`. A process that has left the plugin's process tree is
yours to stop: one that daemonized itself, or a detached one when the plugin crashes.

An error nothing catches, as one thrown in your own timer or socket handler, ends the plugin's
process, and the plugin stays stopped until you reload it. Catch errors in such handlers. A rejected
promise that nothing awaits is only logged.

## The part in the app: `app.tsx`

`app.tsx` (or `app.ts`, `app.jsx`, `app.js`) is optional. It runs inside the Gomsoon app, on the Mac
and on paired devices, and exports a function:

```tsx
import type { App, AppEntry } from "@gomsoon/plugin-sdk/app";

export default ((app: App) => {
  const { Button, Text } = app.ui;

  function Count() {
    const count = app.useRequest<number>("count", null, { refreshOn: ["changed"] });
    return (
      <>
        <Text>{count.data ?? "…"}</Text>
        <Button onPress={() => app.request("reset")}>Reset</Button>
      </>
    );
  }

  app.screens.add({ id: "count", title: "Count", component: Count });
}) satisfies AppEntry;
```

| | |
| --- | --- |
| `screens.add` | A screen in the main area, with a sidebar row unless `sidebar: false`. |
| `settings.add` | The plugin's settings screen, opened from its row under Settings → Plugins. |
| `chat.addCard` | Shown at the end of every chat, with that chat's `agentId`. Render nothing when there is nothing to ask. It starts afresh when the chat is opened again, so keep what must last in `daemon.ts`. Give each question its own `ui.Card` with its id as `key`: a card takes no press for a moment when it is new, or where another button was just pressed, so a double click cannot answer the next one. |
| `chat.addToolRenderer` | Custom isolated card renderer for matching tool calls (`toolNames` or `["*"]`), with a toggle back to the raw tool card and automatic fallback on error. |
| `workbench.addTab` | Adds a tab to the right workbench dock (and phone view bar) inside an isolated frame. |
| `overlays.add` | Adds a collapsible floating overlay widget anchored at the bottom-right of the chat pane. |
| `sidebar.addStatusBadge` | Adds a compact isolated status badge rendered on each workspace row in the sidebar. |
| `composer.addControl` | A small control in the message box. |
| `composer.addAttachmentSource` | Something to pick from the attach button. The text picked is attached as a file, under the app's own attachment rules. |
| `commands.add` | An entry in the command center, with an optional shortcut. With `screen`, only while that screen is open. |
| `request`, `useRequest`, `subscribe` | Talk to `daemon.ts`. |
| `openScreen`, `openChat`, `openUrl`, `toast` | |
| `ui` | `Stack`, `Heading`, `Text`, `Card`, `Button`, `TextField`, `Toggle`, `Select`, `Chips`, `List`, `ListDetail`, `Markdown`, `Notice`. They follow the app's theme and work with a keyboard, a screen reader and touch. |

The types in [`src/app.ts`](src/app.ts) describe each one. Add screens, cards and the rest while the
entry runs. The function it returns runs when the plugin is turned off, updated or removed, or when
the user takes back the permission below; clear your own timers and listeners there. After that,
what the code still holds does nothing: `openScreen`, `openChat`, `openUrl` and `toast` are ignored,
and `request` is refused.

A request that failed may still have run, such as when a paired device lost the connection while
waiting for the answer. Make a handler that starts something safe to call again.

Import `react` as usual: it is the app's own. Other files and packages in the folder are bundled with
`app.tsx`, up to 2 MB. Node's modules are not there, `react-dom` is not provided, and style sheets
cannot be imported; use `app.ui`, or give elements a `style`.

Three examples use it:

- [`issue-list`](examples/issue-list): a screen with a list and details, settings, and commands that
  start an agent.
- [`confirm-card`](examples/confirm-card): a tool that waits for the user's answer to a card in the
  chat that asked. The first answer counts, from whichever device.
- [`snippets`](examples/snippets): an attachment source and a control in the message box.

### What the user agrees to

Each device asks before it first runs a plugin's `app.tsx`, once for each Mac it connects to.
Updates run without asking again; removing a plugin and installing it again asks again. The plugin's
details under Settings → Plugins show the answer and change it. Blocking, removing, turning off or
switching to another Mac runs the function the entry returned; only reloading the app stops what the
code did not clean up there.

This UI code runs inside a sandboxed iframe (`sandbox="allow-scripts"`, opaque origin, `default-src 'none'` CSP) with its own isolated DOM and CSS, communicating with Gomsoon only over an explicit allowlisted RPC bridge. Each mounted surface runs in its own frame (module-level state is not shared across separate surfaces, entry-level `app.request` calls should be safe to repeat, and host actions such as `toast`/`openChat`/`openScreen` should be triggered from components or commands rather than entry-level async code or listeners; entry cleanup runs on the plugin controller when disabled or removed, while unmount cleanup on individual surfaces is best-effort). Because of the opaque-origin sandbox and CSP, plugin UI cannot access `localStorage`, `fetch`, remote images, or the host document; use `app.request` / `app.subscribe` with `daemon.ts` for storage and network calls. On single-thread WebViews where the engine shares the host thread with opaque iframes, a synchronous infinite loop may still stall the view, while out-of-process frames and render/runtime errors are contained with a Reload button. The plugin's `daemon.ts` process still runs locally with your account's access.

A plugin's failure stays in its own place when it is:

- code that does not compile, or throws while it starts (it is then not run again until the
  plugin starts anew or the user chooses Try again),
- a render error in a screen, card or control,
- an error or rejected promise from a handler of an `app.ui` part, or from a command.

The rest is not kept apart. A loop that never ends freezes the whole app. A plugin is not run again
on a device, until the user allows it, once the app has twice in a row stopped responding or been
closed while or just after it started. Changes made to the page directly, such as a style added
through `document`, reach the whole app.

### Shortcuts

Write a shortcut as `Mod+Shift+I`, where `Mod` is ⌘ on a Mac and Ctrl elsewhere. It needs `Mod`,
`Ctrl` or `Alt`, or is one of `F1` to `F12`. Keys used for typing, editing and closing are not taken,
such as `Mod+C`, `Mod+W`, `Mod+ArrowLeft`, or `Alt` alone with a key. Gomsoon's own shortcuts come first, then the plugin installed earlier. The
user can change any of them under Settings → Keyboard shortcuts.

### Paired devices

A device reaches the plugin through the relay, one message at a time. An answer to a request has to
fit in one, a little under 1 MiB, or the request fails there. Send long lists in pages, and large
texts when they are asked for. A published payload that does not fit arrives there as `null`, so
use it as a sign to ask again rather than as the only copy.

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
gomsoon plugin dev word-count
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

The SDK's version is the version of the contract in `src/index.ts` and `src/app.ts`; this is 0.4.0 (backward compatible with 0.3.0 manifests and slots). A new method or
event raises it, and so does a release that changes one. Set `requirements.gomsoon` to the first
Gomsoon version that has what the plugin uses.

The package is not published to npm. It holds only types, which are erased when the plugin is
compiled, so a plugin runs without it. For editor types, copy [`src/index.ts`](src/index.ts) into
your plugin folder as `gomsoon-plugin-sdk.ts` and [`src/app.ts`](src/app.ts) as
`gomsoon-plugin-sdk-app.ts`, run `npm install -D typescript zod @types/node @types/react`, and add
this `tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "es2022",
    "module": "nodenext",
    "lib": ["es2023", "dom"],
    "jsx": "react-jsx",
    "strict": true,
    "noEmit": true,
    "types": ["node"],
    "paths": {
      "@gomsoon/plugin-sdk": ["./gomsoon-plugin-sdk.ts"],
      "@gomsoon/plugin-sdk/app": ["./gomsoon-plugin-sdk-app.ts"]
    }
  },
  "include": ["*.ts", "*.tsx"]
}
```
