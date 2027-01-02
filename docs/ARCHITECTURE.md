# Architecture

```text
+--------------------+         wss:// (Encrypted Relay)                  +--------------------+
|  Gomsoon clients   | <===============================================> |   Gomsoon daemon   |
|                    |                                                   |   (local machine)  |
| - Electron (macOS) |            +------------------------+             | - HTTP + WS API    |
| - Capacitor (APK)  |            |  Gomsoon relay (opt.)  |             | - Provider runner  |
| - Web browser      |            |  Encrypted WS forward  |             | - Session importer |
|                    |            +------------------------+             | - PTY terminal     |
|  (shared React UI) |                                                   | - ~/.gomsoon state |
+--------------------+                                                   +--------------------+
                                                                                   |
                                                                      +------------+------------+------------+
                                                                      |            |            |            |
                                                                Claude Code      Codex     Gemini CLI  Antigravity
```

## Packages

### `packages/protocol`

Shared wire types and Zod schemas for daemon RPC, provider model catalogs, sidebar state, connection profiles, and config.

### `packages/daemon`

Runs locally on `127.0.0.1:7420` by default and stores state in `~/.gomsoon`. Manages CLI processes (`claude`, `codex`, `gemini`, `agy`), scans local CLI session folders for import, runs PTY terminals, persists sidebar order and settings atomically, and keeps an outbound WebSocket connection to the relay while a device is paired or a pairing QR code is open. It uses the hosted relay unless another address is saved. One daemon at a time uses a data folder: it listens on a local socket there, and a second daemon waits a few seconds for it to quit and then refuses to start. To run a second one, give it another `GOMSOON_HOME` and another port, as `port` in that folder's `config.json` or, except for the Mac app, as `GOMSOON_PORT`.

#### Agent tools

`src/agent-tools` serves MCP over Streamable HTTP at `/mcp`. The endpoint answers direct loopback requests without an `Origin` header, and it is not reachable through the relay. Each running turn gets its own token, passed to the CLI in its environment (Claude and Codex) or in the ACP session (Gemini CLI and Antigravity, when they accept HTTP servers); the token ends with the turn or when the chat is archived.

Features add tools with `AgentToolRegistry.register`, which returns a function that removes the tool again. A tool is treated as changing something unless it declares `access: "read"`.

Which chat waits for which turn, and the messages not yet sent, are saved in `agent-tools.json`. A message's ID is also the ID of the turn it starts, so it is delivered once across restarts, and it is never sent into a chat that is busy. Delivered means recorded in the chat: a turn that a restart interrupts is not run again, like any other turn. Messages for a chat that was stopped wait for its next turn.

Only `create_agent` and `send_agent_message` make one chat wait for another. A turn that a delivered message started can finish a task that is still open, but it adds no wait of its own, which is why two agents cannot keep waking each other without one of them sending something. A task that is still open survives a failed turn, so such a failure is reported only when the turn was not started by a delivered message.

#### Chat titles

The first task in each chat starts one background naming request using the chat launch account. It sends up to 8,000 characters of the first task without attachments or conversation history. If a new worktree also needs a branch, the same request returns both names. A provider title can replace a prompt preview if generation fails. The caller-only `set_session_title` tool sets an exact ticket title or a manual name. Manual names take precedence over tickets, and neither can be replaced by automatic naming.

On upgrade the daemon processes legacy prompt previews one at a time using the stored provider and account. It skips archived chats, imports, scheduled runs and titles that differ from the old preview. The local `.chat-title-migration-v1` file records attempted session IDs and completion. A failed request leaves the original title intact.

#### Conversation forks

The daemon records the checked-out commit on new prompts and completed replies when available. The fork preview resolves a file baseline independently of the conversation boundary. Creation recomputes that baseline and rejects a changed preview. An earlier Git commit is selected by object ID, never guessed from a timestamp. A broken checkout must not become a folder copy.

The new session has a fresh ID, its own attachment files and a copy of the saved messages through the selected ID. The first prompt uses the provider handoff path, with no native session, pending permissions or rewind journal from the source. The source reference also identifies duplicate requests after reconnect.

#### Worktrees

`src/worktrees` makes and removes git worktrees. Every git call goes through `src/git/run-git.ts`, which turns off the hooks, fsmonitor and diff tool that a repository configures; a call that reads or writes file content also turns off its filters and merge drivers, as far as the repository's own config names them; a populated submodule's config is not looked at. A git that does not exit on its own is an error, never an answer.

A worktree counts as Gomsoon's only while the workspace record and a `gomsoon-worktree.json` in the worktree's git folder name each other and the same folder. Removal asks git what is there, compares a fingerprint of that with what the user confirmed, and asks once more right before `git worktree remove`. Git does not say what changed inside a submodule or another repository in the folder, so the fingerprint takes in the names, sizes and times of their files, and files written where a submodule was never checked out are listed by walking it. A folder holding a repository that a worktree elsewhere depends on is kept. Before removal, commits that only the worktree's reflog, its own refs or an unfinished rebase still point at are given refs under `refs/gomsoon/kept`. Nothing here deletes files itself or prunes, and `--force` is passed only when the user or an agent accepted the loss. The one thing removed by hand is an empty `modules` folder in git's folder for the worktree, which git would otherwise refuse over. While a folder is being archived, `RemovingFolders` keeps new turns, terminals and workspaces out of it, and its workspace stays listed until the folder is gone. Archiving a plain folder locks just that path. Plugin tool calls hold their working directories until the host replies or stops, even if the caller times out. Deletion refuses to proceed while any such call is inside the folder.

When Gomsoon chooses a new branch name, the workspace records it in `pendingBranch`. The first saved message consumes that field through the workspace write queue before a separate naming request uses the first launch’s provider and account. The daemon checks ownership, the starting commit and the branch’s creation record again after checking configured remotes. The workspace label follows the branch if it still matches the placeholder. The worktree path stays intact.

The branch of each workspace is read from git's own files whenever workspaces are listed, and a three second watcher announces changes. `gomsoon.json` is read from the new worktree, or from the source checkout when the new branch has none. It and `.worktreeinclude` are read only when they are regular files of at most 64 KB. Setup and teardown approvals are stored separately in `worktree-setup.json` and `worktree-teardown.json`, keyed by repository and command list. The removal confirmation includes the teardown plan. The workspace records a cleanup attempt before the first command starts so a restart cannot retry it unattended.

#### Schedules

`src/schedules` keeps one private JSON file per schedule in `~/.gomsoon/schedules` and looks at the clock once a second. A run is recorded, with the next time already moved on, before anything starts, so a daemon that dies part way does not run that time again; after a restart the run shows as interrupted, and reports from other agents no longer wake its chat. A run is an ordinary chat turn, so it follows account fallback and quota waits like any other turn.

The cron reader is in `packages/protocol`, so the daemon and the form's preview of the next runs share it. Cron times are local to the schedule's time zone. A time the clocks skip runs once, right after the gap, and a time that comes twice runs once, except for expressions whose minute or hour starts with `*`, which follow real time. While the Mac sleeps the daemon stays alive, and one run covers every time that passed. The same holds for times that pass while the schedule's last run is still going. Times that pass while the daemon is not running are not made up. While the schedules folder cannot be read, requests get an error instead of an empty list, no schedule runs, and the daemon tries the folder again at each look at the clock.

The app and paired devices use `/api/schedules`, agents use the schedule tools, and scripts use `~/.gomsoon/bin/gomsoon schedule list` and `schedule run-once <id>`, which the daemon writes at every start together with its port in `daemon.json`. An agent cannot create, resume, or run a schedule whose access mode is looser than its own, and can change one only if the change leaves it no looser.

#### Notifications

`src/notifications` decides what the user is told and hands it to channels. A channel says which kinds it wants and whether it delivered; the Mac app is the only one, passed to the daemon as `notificationSender`, and a daemon started on its own has none. Clients report the chat on screen with a `client_presence` message, which is forgotten when the connection closes.

Phones are not a channel, because they are told later and can be told to forget. `phones.ts` keeps each phone's address, key and choices in `push-devices.json` (readable by the user only), encrypts every message with AES-256-GCM under the key that phone made, pads it, and posts it to `/push` on the hosted relay. That is also so for a Mac that uses its own relay, because Google only takes messages from the project the app was built with. The relay passes the message to Firebase Cloud Messaging and stores nothing. The desktop app tells the daemon whether the user is at the Mac (`userIsHere`); the center then holds a notification back from the phones for a minute. When the user has seen one, the phones that got it are sent a `dismiss` with its id, marked `quiet` so that it does not wake them: Google holds back messages to an app that is often woken without showing anything. A phone reads and changes only its own entry, at `/api/push`, and the daemon takes the device from the encrypted channel, never from the request.

On iPhone the encrypted notification ID links each delivered copy to the Mac's per-phone list. The phone snapshots Notification Center before fetching active IDs at `GET /api/push`. It removes duplicates and settled alerts on foreground or reconnect. If a foreground banner cannot be validated in time, iOS keeps it silently in the list. A tap sends the ID and a unique tap ID to `POST /api/push/open`. Only a recipient can claim a live alert. The Mac marks it seen across devices immediately, even if quiet dismissal fails. It remembers the latest claim for that pairing in memory so a lost reply can be retried until the chat is seen or the request is answered. This never answers an approval.

On the phone, `PushService` decrypts, and `PushInbox` remembers the ids it has shown and the ids taken back, because Google may repeat messages and does not keep their order. One that Google kept for a while is shown silently first and rings three seconds later, unless the message that takes it back has arrived by then.

Electron reports a notification as shown even when the user has not allowed them, so `packages/desktop/native` holds a small helper that reads the permission from macOS. The build compiles it on macOS only. macOS also refuses notifications from an app that is not signed or that runs from a temporary folder.

#### Plugins

`src/plugins` installs plugins into `~/.gomsoon/plugins` and runs each one in its own process and process group, so that a plugin that loops, leaks memory or exits takes down only itself. esbuild compiles the entry into one module; `zod` comes from the host. The process talks to the daemon in lines of JSON over its own pipe, not Node's IPC, which parses inside the daemon where junk would throw; the daemon checks every message, stops a plugin that sends more than 8 MB in one, and sends the app only the end of a long log. A plugin's tools are in the agent tool registry exactly while its process runs. A process that stops answering pings is killed, and one that is turned off gets a stop message, then `SIGTERM`, then `SIGKILL`, sent to its group and to the groups its descendants made. A failed plugin is not restarted by itself.

The app and paired devices use `/api/plugins`, and a plugin's own screen reaches it at `/api/plugins/<id>/requests/<name>`. `packages/plugin-sdk` holds the types, the guide and the examples. Timeout-guarded intercept hooks (`beforePromptSend`, `beforePermissionPrompt`, `beforeToolDisplay`) run in plugin install order over fd 3 with a 2-second per-plugin timeout and fail-open/fail-safe policies; `gomsoon plugin dev <id>` watches an installed local folder plugin and triggers daemon + UI reloads on save.

A plugin's `app.tsx` is bundled by the daemon into one CommonJS module of at most 2 MB that takes React from the sandbox guest runtime. It exists only while the plugin's process runs. The app reads it in slices by its hash, so that it passes through the relay, and a changed bundle cannot be mixed with an old one. `packages/web/src/plugins/app` runs each plugin's UI inside a sandboxed `iframe` (`sandbox="allow-scripts"`, opaque origin, strict CSP) after the user allows the plugin on that device, and drops what it added when the plugin's state or hash changes. Host-to-plugin communication uses an explicit allowlisted `postMessage` RPC bridge with live light/dark theme token synchronization, resize notifications, and scoped daemon RPC calls. In-frame error boundaries, unhandled exception listeners, and host-side init/heartbeat watchdogs contain failures and unresponsive plugins to a recoverable fallback with a Reload button without crashing the chat view (on single-thread WebViews where opaque iframes share the host thread, a synchronous infinite loop may still stall the view). A mark kept around the start of a plugin means one during whose start the app was twice in a row gone is not run again by itself. The desktop app opens no window for a link from the page; web and mail addresses go to the programs for them. The bundle carries a contract version, so an older app asks to be updated instead of running it. A line a plugin leaves in a chat is a stored system message, which is never handed to an agent.

### `packages/relay`

WebSocket relay that forwards encrypted frames between a daemon `route` and paired clients, and keeps no messages. Clients and daemons encrypt payloads end to end using X25519 and ChaCha20-Poly1305 with the daemon public key from the pairing QR code. It enforces per-route client limits and max payload sizes, limits connections, message rate, and bandwidth per route and address, and stops forwarding when a day's or month's transfer limit is reached. [`packages/relay/README.md`](../packages/relay/README.md) covers deploying it.

A paired device uses the same workspace, chat, diff, and terminal handlers as the local web app, so pairing a device lets it run code on the Mac. The daemon answers 403 for config, profiles, accounts, relay, and pairing routes, leaves provider accounts out of remote session state, trims diffs to one relay frame, and pauses terminal output until the device acknowledges it.

Everything for a device goes through one connection in one line, which can be as slow as 8 KB/s, so no message may be large and the open chat goes first. The hello carries the newest part of the session list; the device reads the rest page by page once its chat has arrived, and is then told only what changes. Of a chat it gets the end, about 64,000 characters, and asks for what comes before that as the user scrolls up. A message too long for one part is cut, and says how much of its start is missing. Older clients, which do not ask for pages, still get the whole list. The app checks what a paired Mac sends before using it: a malformed entry of a list is left out, and a malformed chat shows an error in its own place with a way to load it again.

#### Terminals on several devices

A program draws for one size, so every device showing a terminal shares it. The size is that of the device in use: the one where the terminal was opened, brought to the front, clicked or typed in last. The daemon keeps that owner in `src/terminal/pty-manager.ts` and announces each change at its place in the output. The other devices show the same screen shrunk to fit, with a button to take over, and do not pass on what their terminal emulator answers to a program's questions, so that a program gets one answer. A device that loses its connection keeps the size for a minute, and reconnecting by itself does not take it. The daemon keeps the last 512,000 characters of output. A device that falls more than 256,000 behind skips to the newest part, and the program is asked to draw its screen again once the device has caught up.

### `packages/web`, `packages/desktop`, `packages/mobile`

`packages/web` builds the shared React app to `packages/web/dist`. `packages/desktop` loads that build inside Electron and manages the local daemon as a separate detached process over an owner-only Unix socket (`desktop.sock`), reattaching when the version matches and restarting the daemon on version mismatch. By default quitting the Mac app (`⌘Q`) stops the daemon; enabling `Keep daemon running after quit` leaves the daemon running in the background (while `Gomsoon → Quit and Stop Daemon` stops both). It shows the daemon's notifications while the app is open, and hands the daemon the macOS login item, which `/api/login-item` reads and sets from this Mac only; a packaged app that macOS starts at login opens no window. Errors and warnings of the app and its daemon go to `~/.gomsoon/logs/gomsoon.log`, which only the user can read and which keeps the last one to two megabytes. `packages/mobile` bundles the same `packages/web/dist` directory inside Capacitor. On Android 15 and later the app insets the page from the system bars and the keyboard itself.

## Chat settings

A chat stores its model, effort, speed and access mode. Codex supplies service tier IDs and labels. Claude Code reports Fast support per model. The daemon checks nonstandard speeds against the launch account and sets the tier for each Codex thread and turn or the fastMode setting for each Claude process. `PATCH /api/chat/sessions/:id` changes them without a message, and sending a turn can carry them too; a paired device uses the same route. Each turn takes a copy when it starts. A message from a device or from an agent is refused when it asks for more access than the chat has. One that moves the chat to another provider carries the mode picked for it, and what the device saw the chat run on (`seen`); it is refused when that no longer holds.

Access modes have names of their own, ranked by how much an agent may do without asking: `plan`, `ask`, `edits`, `review`, `auto`, `full`. `packages/protocol` lists which ones each provider accepts, offers and starts in, and the runtime maps them to what the CLI calls them. A provider without a mode gets the closest one that ranks no higher. A turn stops when Claude Code or Codex reports another mode than the one asked for, or an ACP agent refuses it.

A turn can name another provider. The daemon then drops the native session, marks the chat with `pendingProviderHandoff` and puts the conversation in front of the prompt, until a turn finishes. Catalogs list the access modes the daemon knows; a client leaves out switching and the newer modes when they are missing, since an older daemon would ignore the provider.

Outside full access a Codex app-server turn names its writable folders and its approval reviewer again, because a thread and a config file can both carry wider ones, and nothing is sent if Codex still reports a wider sandbox.

Codex reports the model and effort of a thread. The chat records them when none was picked, so that a switched account is checked against the model the conversation really uses.

Antigravity uses `agy acp --gemini-dir` for additional accounts, with a private `.gemini` directory per account. Login, status, usage, model discovery, chat naming and logout run with an account-specific HOME. A chat turn names the account only through `--gemini-dir` and keeps the user's own HOME, so its tools, MCP servers and `~` imports see the same files on every account. The daemon links global rules (`GEMINI.md` and `rules/`) and skills, filters MCP definitions and leaves writable CLI state separate. Without managed accounts an existing installation retains its standalone quota wait, unless the user explicitly unlinked the default account.

A turn on an additional account first checks that account's own model list, which is cached for five minutes. A model that the list of the default login does not name, such as an alias, is not checked.

### Agent catalog

The [bundled inventory](../packages/protocol/src/agent-catalog.ts) contains all 38 IDs from the v0.22.4 reference catalog plus Oh My Pi. Its 39 rows comprise 24 standalone commands, 12 npx entries, two uvx entries and one built-in entry. The [host command table](../packages/daemon/src/providers/catalog-commands.ts) supplies arguments and environment overrides. A release can change the table for new registrations. Existing entries retain their saved commands.

The [twelve provider integrations](PROVIDERS.md#host-setup-for-the-twelve-integrations) overlap this inventory. On a fresh host, Gemini CLI uses the existing adapter instead of the reference npx command. The standalone fx row resolves to the registered fx adapter. Hoplite and Oh My Pi acquire their specialized behavior through ACP registration. The other 35 rows use general ACP support. The remaining eight integrations are outside the catalog.

Desktop and paired clients use `GET /api/agent-catalog` for host status. A paired device can post an ID to add or include an `enabled` flag to toggle an existing catalog registration. The daemon checks pairing and resolves the ID locally. Unknown IDs, extra command fields and duplicate additions fail. A matching manual command can already own the row. A new registration gets a stable `acp-` ID that chats and schedules keep across restarts. The catalog ID is a lookup key, not a replacement for that stored provider ID.

[Provider plugins](../packages/plugin-sdk/README.md#coding-agents-without-acp) register independently through `gomsoon.providers.add`. The host binds the ID to its source. Removing an integration leaves the transcript associated with its original ID. A plugin receives a stable session ID and implements its own conversation recovery.

### Provider capabilities

Model catalogs keep effort identifiers separate from display names. ACP discovery reads dependent choices in a temporary session. Each turn checks the selected model's options again and verifies a change before sending text. A label never becomes a command argument. Muse uses per-turn reasoning tiers and its session compaction method. Hoplite uses its thread compaction extension and follows the resulting run.

See [provider coverage](PROVIDERS.md). Before adding a provider, apply the [provider ticket checklist](agents/issue-tracker.md#provider-tickets).

### OpenCode

OpenCode runs over `opencode acp` with the host's own sign-ins and configuration. A model keeps OpenCode's `provider/model` ID, so two backends with a model of the same name stay apart. Discovery opens a temporary session to read the model list and deletes it again. Gomsoon does not switch OpenCode accounts. OpenCode 1 can have a user command named compact. The context control must never invoke that command.

OpenCode runs commands and edits without asking unless its configuration says otherwise. Each launch therefore loads a small plugin, written to `provider-identities/opencode-policy` and named in `OPENCODE_CONFIG_CONTENT`, that applies the chat's access mode. In Ask, everything except reading and searching asks, even when the configuration allows it. In Plan, edits are refused and commands ask. Allow all answers OpenCode's questions with yes. A denial in the user's configuration stays in every mode. OpenCode 2's own tools that act without a permission check, such as creating automations, worktrees or other sessions, work only in Allow all. Other OpenCode plugins are trusted code. The tools they add follow OpenCode's rules, which do not check them unless the tool asks.

The plugin also adds an agent with a name that is new for each launch. When OpenCode does not list it, the plugin is not in force and nothing is sent.

OpenCode commands such as `/review` work only in Allow all, because OpenCode runs the shell commands inside a command's template without asking. A message that starts with a slash but names no command, such as a file path, is sent as plain text.

Subagents are off, except in Allow all on OpenCode 1. OpenCode 1 does not forward a subagent's question, which would hang the turn. OpenCode 2 runs subagents in the background, and the process ends with the turn. OpenCode 1 installs an npm package into its configuration folder before the first launch with a plugin, so the first message can take a few minutes.

The built-in provider steps aside for a plugin that registered `opencode` earlier and for an enabled custom agent that runs `opencode acp` without environment values. While it is registered, such a custom agent cannot be added or enabled.

### Custom ACP agents

On the Mac, open **Settings → Providers & Accounts → Custom → Add agent**. Enter a display name, an absolute executable path or a program on PATH, and one literal argument per line. For example, enter `my-agent` and put `acp` on the next field's first line. No shell expands quotes or variables. Only register trusted programs. They run with your local account's access.

Put credentials in the environment fields. Each program receives a small base environment and its own overrides. The daemon stores non-sensitive settings in `custom-agents.json` under its data directory, readable and writable by its owner (`0600`), and stores sensitive environment values in macOS Keychain with only key references written to `custom-agents.json`. Existing plain-text secrets in `custom-agents.json` are migrated to macOS Keychain automatically and non-destructively on daemon startup. Saved values stay masked when editing. The local settings endpoint checks the current revision before replacing an entry. Paired devices receive the display name and available chat controls and cannot read or change the command.

Discovery opens a temporary ACP session. An agent with no model list uses its default. Custom agents use Ask mode. If an agent lists modes, it must accept Ask before it receives a prompt. Agents can request permission during a turn. Approval for one operation never selects an agent's permanent grant.

Disabling an agent stops its active turns and leaves previous messages readable. Re-enabling it preserves the same ID. A change to the executable, arguments or environment requires confirmation on the next send in each earlier chat. After confirmation the daemon starts a fresh native session with conversation context and clears earlier permission grants.

#### Hoplite

Hoplite is added from the agent catalog and runs `hoplite acp`. Its agent works in a cloud sandbox on the repository's GitHub copy. It does not read or change the local folder, so push local commits first. The chat's repository must be linked to a Hoplite project. Otherwise set `HOPLITE_PROJECT_ID` for the daemon, or add a custom agent with `--project`. The model list appears only when a project is pinned that way. Other chats use the project's own model.

Sign in on the host with `hoplite login`. The daemon never opens the sign-in page by itself, because a message can come from a phone. Accounts follow that sign-in and are not switched.

A run continues in the cloud when the connection or the daemon stops. The daemon saves the thread's ID before it sends a message and never sends one again. The next message reopens the same thread and joins a run that is still working. A new thread starts only when Hoplite says that the old one does not exist, and never to resume a turn whose message may have been sent.

After a daemon restart, an interrupted turn looks at the thread first. If the run is still working, the chat follows it. If it finished, the chat shows its answer. Only a run that was stopped, as the daemon does when it closes, gets a message to continue. In every other case the turn ends with an error and a link, and nothing is sent.

Stopping a turn waits up to five seconds for Hoplite to confirm, and the chat says so if it does not.

Hoplite sends an agent's question as a permission request with one option per answer. The chat shows the question with a link and leaves it open, so the answer is given in Hoplite. A permission that someone decides in Hoplite first disappears from the chat.

## Chat attachments

Clients upload a file to the daemon in 96 KB chunks before the message is sent, then send the attachment ids with the turn, so an upload that breaks off resumes from the last stored byte. The daemon keeps each file under `~/.gomsoon/attachments/<chat>/<id>/` with owner-only permissions, drops uploads that were never sent after a day, and removes a chat's files after the chat is gone. Images go to each provider in its native image input (inline for Claude and ACP agents, up to a size limit; as a local path for Codex); every file is also named by its local path in the prompt.

## Shares from other Android apps

`ShareActivity` receives the share intent, copies its text and photos into `files/shares/<id>/` while the other app still grants access, and then starts `MainActivity` with a plain launcher intent. `MainActivity` never holds a share intent, so Android cannot deliver one again after a restart. A share counts only once its `share.properties` is in place; that file is written last, by a rename.

The activity is exported, so any app can send it addresses. It opens `content://` addresses only, and none that belong to a provider of Gomsoon itself; otherwise another app could have Gomsoon read its own private files.

`SharePlugin` lists, trims and clears these folders for the web app. `packages/web/src/share/review.ts` merges them into one message and photo list and remembers in `localStorage` which shares it has merged and which are done. The draft is saved first, then the share is marked done, and then its folder is deleted, so closing the app in between neither loses the text nor, as long as `localStorage` works, brings the share back. Adding uses the existing drafts: the text goes into the draft of the chosen chat and the photos take the attachment upload above.

## Shared projects after desktop quit

The desktop-managed daemon owns signaling, direct WebRTC data channels, host
sessions and member reconnects. With Keep daemon running after quit enabled,
closing Electron only detaches the desktop bridge. Notifications and save
dialogs require the desktop. Only Electron supplies a save destination,
separately from the renderer request.

When team signaling is configured, Electron unlocks the team key with
safeStorage and passes it once on the newly spawned daemon's stdin. A
reattaching client never sends a key to an existing socket. The daemon
keeps the key in memory and stores authenticated ciphertext in team-keys/v2.
The first unlock publishes the migrated records together, including offline
leave markers. The original encrypted files remain untouched. Once v2 exists,
a read failure never triggers a fallback to stale memberships.

A new daemon without a key cannot host or resume shares. If the keychain was
locked at startup, unlock it and restart the daemon through the desktop app.


## Desktop computer tabs

The desktop stores saved relay pairings by daemon fingerprint. The active pairing still uses the single-host record so older clients and local notification routing recognize it. Switching tabs reloads the renderer with a new request destination. A separate relay client per other connected Mac tracks permission IDs and completed chats without merging those chats into the active workspace. A local socket tracks approvals while viewing another Mac. Mobile keeps its single-host flow.

Only the main frame at the app origin can request a remote desktop alert. The main process supplies the message text and returns the fingerprint and optional chat ID on click. The renderer checks that the computer is still saved and connected by choice before opening the conversation.
