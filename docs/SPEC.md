# Gomsoon v0.1 spec

## Stack

- Runtime: Node 22+, TypeScript, pnpm workspaces
- UI: React + Vite (`packages/web`)
- Desktop: Electron for macOS (signed DMG and ZIP on GitHub Releases)
- Mobile: Capacitor for Android APK (GitHub Releases in v0.1; Google Play and App Store later)
- Remote access: End-to-end encrypted WebSocket relay (`packages/relay`, Noise_NK X25519 + ChaCha20-Poly1305) with QR pairing
- Local data directory: `~/.gomsoon`

## v0.1 scope

1. The local daemon runs [twelve integrations](PROVIDERS.md), catalog and custom ACP commands, and plugin agents. Desktop and paired clients share the host’s provider IDs and supported model controls. Configure custom commands and credentials on the host. Provider settings include environment variables, `appendSystemPrompt` and agent profiles.
2. Native session discovery and bulk import of active sessions from `~/.claude`, `~/.codex`, and `~/.gemini/antigravity-cli`.
3. Server-synced sidebar state (project order, workspace order, pinned workspaces, and visibility toggles) shared across desktop and mobile.
4. Workspace chat view with streaming output, tool call display, permission prompts, git diff viewer, and an embedded PTY terminal.
5. Settings page with keyword search.
6. End-to-end encrypted relay pairing via QR code with automatic reconnect after sleep or reboot. Paired devices run agents, approve permissions, read diffs, and use terminals; API keys, provider accounts, profiles, daemon settings, and pairing are managed only on the Mac.
7. macOS DMG and Android APK release builds.
8. Claude Code, Codex, Gemini CLI and Antigravity each have their own account priority order. When an account reaches its quota or its login expires, the turn continues on the next account. When every usable account is out of quota, the turn waits for the earliest reset and resumes. Fallback and waiting can each be turned off per provider. Antigravity accepts the default `agy` login and additional personal Google accounts. Each has one cooldown across models. A switch starts a fresh conversation with recent context, the current request and any partial progress. Only the default login is scanned for native imports.

## Shared projects (experimental)

Packaged desktop apps use `wss://relay.gomsoon.com/signal` for setup and
`stun:relay.gomsoon.com:3478` for IPv4 address discovery. A custom
`GOMSOON_TEAM_SIGNALING_URL` replaces these defaults. Configure discovery separately
with `GOMSOON_TEAM_STUN_URLS` when using a custom endpoint. The host Mac keeps the project and must stay online.
Signaling sets up a direct connection. If the two Macs cannot connect directly, the app
does not relay project data through the signaling server.

- Right-click the project in the sidebar or open its **…** menu and choose **Share…**. Review the files, chat history, command output and attachments before inviting someone you trust. The project includes its worktrees, including ones added later. Check the joining device and code before approving it.
- Members can download permitted files. Only members granted AI access may start tasks on the host’s plan. Account order and automatic switching follow the host’s project settings. Shared runs use an isolated Linux environment. The current provider path is Codex. Live account and multi-provider support still need release verification.
- A new share starts with readers. The owner can continue normal desktop chats in the approved folder. Readers see completed messages, attachments and command output. Granting AI access or running a shared task closes this personal execution path for the rest of the share, including after withdrawal. An earlier task may have changed files in the project.
- On desktop, shared projects use a people icon in the same sidebar as personal folders. Select a chat to open it directly or use **+** to start a team draft. Use **Team** to manage access. Personal chat actions cannot move chats into or out of a shared folder or delete a shared chat. Review conflicting edits together before applying them. Changes made outside Gomsoon, including deletions, remain the host’s responsibility.
- Shared and private chats use the same screen and message box. A shared chat adds the author of each message and the result of each task. It leaves out what needs the reader's own computer: links to local files, skill and file suggestions, attachments in a new message and plugin controls.
- Ending sharing stops access. It cannot recall files already downloaded by a member.

## Starting a chat

- In **Add workspace folder**, filter recent project folders, paste an absolute path, or browse folders on the connected computer. In the local Mac desktop app, **Browse folders…** opens the macOS folder picker. Selecting a folder fills in its path. Cancelling keeps the previous selection. On mobile, in a browser, or when connected to another computer, choose **Use this folder** in the built-in browser. Recent folders use the latest project or chat activity and omit linked worktrees.
- Starting a new chat (from a project’s `+` button, **New chat**, or **Add workspace folder**) opens a local draft without adding a chat to the sidebar or creating a worktree until the first message is sent.
- Adding a Git checkout at its root starts a draft with **New worktree** selected. The first send creates the chat and the worktree. **Main folder** applies only to that draft. Opening an existing linked worktree keeps its folder.
- Type `/` to filter personal and project skills and custom commands for the selected provider. Tap a suggestion on mobile. On desktop, use the arrow keys and Enter or Tab, or click an item. Escape dismisses suggestions. A selection inserts the slash name at the cursor followed by a space. Type arguments on the same line. Put each skill on its own line and leave a blank line before the shared message. Codex receives selected skills with a dollar sign. Commands, unselected text and other providers keep the slash.
- Type `@` to insert a file path relative to the chat folder. Search skips hidden folders, links and common build outputs. It returns up to 50 matches from the first 600 directories and 20,000 entries.
- In a private chat, or a shared chat the member can write in, selecting text inside one agent reply shows **Reply**, **Side chat** and **Copy**. **Reply** opens an editor under the passage. **Add to draft** marks the passage with a numbered badge and adds a matching numbered entry to that chat's draft in insertion order, next to existing text and attachments. Clicking a passage marker scrolls to and highlights its draft entry; clicking a draft number jumps back to the marked passage. Editing changes only the answer while keeping the quoted passage read-only, and removing a pair renumbers the remaining markers and entries in sync, including for repeated text. A pair with an empty answer blocks sending. Pending pairs and their markers are restored when returning to the chat and kept for retry after a failed send. Pairs go out as Markdown quotes, each followed by its answer, before the rest of the message. A message that starts with a slash or dollar command goes before the pairs instead. Nothing is sent without an explicit send.
- Choosing **Side chat** opens a side panel on desktop or a dismissible dialog on a paired phone without interrupting the main chat. The side chat starts with the main chat's provider, model, permission mode, workspace and conversation context up to when the side chat opened. File changes are shared with the main workspace, while turns, approvals and cancellation stay independent. Selecting **Quote in main** adds only the chosen side answer to the main draft without sending it. Archiving or deleting the main chat stops and archives or deletes its side chats; restoring an archived main chat does not reopen archived side chats. **Activity** routes side-chat device activity back to the main chat.
- The prompt starts at six lines when space allows. It grows upwards to 62% of the viewport, then scrolls. A message shows its action count and status. Expand it to inspect commands. Failed actions and approval requests remain visible.

## Forking a chat

1. On desktop or a paired phone, open **More message actions** under a completed prompt or reply and choose **Fork from here**.
2. Check the file starting point below that message. Select **Create fork** to open a separate chat and workspace. The original can keep running. Its draft, later messages and files stay in place.
3. Scroll up in the new chat to read the copied conversation through the selected message. The divider links to the original. Send a new message to continue independently. Earlier actions and approvals do not run again.

For a Git checkout, the new branch and worktree start at the commit recorded for that message. If it is unavailable, the confirmation shows the current commit instead. Uncommitted edits and untracked files stay behind. The usual workspace include and setup rules still apply.

For a folder without Git or before the first commit, the fork copies the current files, including hidden files and later edits. Check the size and sensitive contents before continuing. Git metadata, links and special files are skipped. The copy is an ordinary workspace and its folder stays on disk when archived.

## Moving chats

Drag a chat by its handle to see projects and Recents, or choose **Move to…** in the chat menu. In manual order, drag within a list to reorder it or past the top or bottom of the list to show destinations. Empty projects and empty Recents accept chats. **New project** opens the folder dialog. Cancelling leaves the chat in place.

Pinned chats stay visible in their original project or Recents list with a pin badge, and show their project or Recents label inside Pinned. Dragging an unpinned chat shows a drop zone in Pinned to pin it without changing its project or folder. Dragging a pinned chat outside Pinned—or using **Move to…**—moves it to the chosen project or Recents (or back into its own project) and unpins it.

Moving keeps the same conversation and leaves existing files in place. Future turns use the destination project folder. Moving back to Recents keeps the last working folder.

## Chats and terminals that go on elsewhere

- A paired device shows the newest part of a chat first and loads earlier messages while the user scrolls up.
- A reply that Gomsoon stopped before it was finished, such as in a crash, says so. The last one offers to put its message back in the box; nothing is sent by itself. A message that never ran because of a restart is reported as not sent, so that sending it again runs it once.
- A reply waiting for quota shows the wait on a paired device too, with Cancel and without the account.
- A terminal takes the size of the device in use. Another device that shows it at the same time shrinks it to fit and offers "Use here".
- A chat that the app cannot read shows an error in its own place, and everything else keeps working. Only when the whole app cannot be drawn does it offer to disconnect.

## Deleting chats

- Choose **Archive** in any chat menu. On desktop, hover over a chat and use the arrow beside its menu. A running task needs confirmation before it stops. For a chat-only archive, **Undo** restores the chat for ten seconds without restarting the task. When archiving the last chat would discard work, review the worktree warning first. Confirmed file deletion cannot be undone.
- Open **Archived** above Settings to search by title or project. Select a task to read it, or choose **Restore** to reopen it. See [Archived tasks](SPEC-archived-tasks.md).
- After the undo window, Gomsoon can release a clean worktree it created when its last chat is archived. It keeps the branch and recreates the checkout at its original path on restore. Local changes, ignored files, pending cleanup commands and other users of the folder prevent automatic cleanup. A conflicting path or unavailable branch leaves the chat archived.
- **Remove project…** previews all checkouts under the project heading. Confirmation stops running tasks, archives the project's chats, closes its terminals and removes the project from the sidebar. Only eligible Gomsoon checkouts are removed. The original project folder, external checkouts and branches stay on disk. Restoring a chat reopens its folder.
- Choose **Delete chat…** from a chat’s sidebar menu, including in Show archived. Cancel leaves the chat, any running turn and its files alone. Confirming stops the turn before deleting the chat. An imported chat stays hidden in Gomsoon even after another import. Its external source remains intact.
- Each confirmation starts with **Keep this folder**. Only a verified, idle, private folder created for this chat can be moved to Trash. Moving the chat into a project and back does not transfer ownership of the project folder. Other chats sharing a folder can still use it after the original chat is gone.
- The Mac checks the folder again on confirmation. If it is no longer eligible or the system Trash utility is unavailable, Gomsoon keeps the files and reports the outcome. Archiving a chat never moves its files.

## Activity

Open **Activity** in the sidebar on the Mac or a paired phone. Each active chat groups its recognized device, simulator, browser and Mac operations. Choose its title to return to the chat. Reads, controls and observed waits are separate. The last completed operation stays until that turn ends. Elapsed times start when the host observes an operation.

Only the connected host contributes activity. A tab can show its site and a number, never a full URL or page title. Device labels omit serial numbers. Commands and environment values stay off this surface. A recognized process without a known chat appears under **Unknown chat**, without a link or stop button. Opaque scripts and providers that do not report tool details can leave gaps. An empty list does not guarantee that a device is free.

## Subscription usage

- Select the percentages above Projects to see the limits of each connected account. Pin individual limits and drag accounts or use the arrows to order them. The sidebar shows as many pinned limits as fit in the available width, with additional pins behind a count. These choices and the Used or Remaining preference are local to the device and host.
- The AI menu shows a limiting percentage when a reading is available. Use the account cards for model-specific limits and reset times. Low remaining limits change color at 20% and 10%. Usage never changes which model runs or sends a notification.
- History compares accounts over the same window length. Select a series to hide it. A reset or a long gap breaks the line. A forecast requires a sustained decline within the same reset cycle and appears only when the current pace would exhaust the limit before reset.
- While the app is visible it checks the host cache every minute. Codex uses the app server. Antigravity uses its usage command. Claude Code and Gemini CLI need compatible English interactive quota screens. The host also accepts quota events from active Codex and Claude turns. Missing readings stay unavailable and failed refreshes mark older values as stale.
- The daemon keeps a rolling 90-day history in a private usage.json file in its home folder. Paired devices get account aliases. Personal agents can call the read-only get_usage tool for current limits without account names or history.

## Chat context

The bar above the composer shows the latest context reading for this chat. The percentage uses the working window, so 120,100 tokens fill 30% of 400K or 12% of 1M. The remaining count is the difference. A provider can reserve space and compact earlier. When it reports that threshold or an item breakdown the expanded bar shows it. Missing readings stay unavailable.

- Claude Code supplies its context report. Codex supplies the last request on the parent thread. ACP agents can supply session usage updates. A running reply keeps its window.
- A window choice applies at the next launch and becomes the default for new chats with that provider and model on this host. Auto removes the override. The host passes a Claude Code launch flag, Codex thread configuration or an Antigravity process environment variable where supported. It leaves the CLI settings files alone.
- Manual compaction asks for confirmation and needs an idle chat with its original session. Codex uses its thread operation. Claude Code and compatible ACP agents must offer their native command. A new reading replaces the previous one after compaction.

## Chat settings

Two buttons under the message box choose what a chat runs on. One opens the AI, model, effort and available speeds in one panel, the other the permissions. A turn that is running keeps the settings it started with; what is picked meanwhile applies when it ends. A reply waiting for quota keeps its permission until the wait ends.

- In personal chats, Speed appears below effort when Claude Code or Codex reports a choice. A new chat starts at Standard. A faster speed belongs to that chat and survives a restart. Switching AI or picking a model without that speed clears it, even when switching back. The model button shows a bolt for a faster speed and its name where space permits. Higher speeds can cost more. Gomsoon never enables billing.
- A chat can move to another AI at any time. The switch waits for the next message, says so above the message box, and can be cancelled. The new AI gets the conversation so far with excerpts of what tools returned, and values that Gomsoon knows to be secret are taken out. A line in the chat marks the move, and every reply names who wrote it.
- A message is refused when another device has moved the chat to another AI since, and a message that moves the chat also when its permission changed. The text stays in the message box.
- The new AI gets the permission last used with it, if that allows no more than the chat did, and otherwise the closest one that does not. Codex has no mode that asks before every change, so its default permissions stand in for one.
- If the first turn after a switch does not finish, the next one hands the conversation over again.
- Permissions have the names each CLI gives them, listed from least to most permissive. New chats start where the CLI starts at a terminal: Claude Code in Auto (in Manual for a model without auto mode), Codex in Default permissions, Antigravity and Gemini CLI in Default. Chats from before keep what they ran with, under its real name.
- A turn does not run when the CLI does not take the chosen permission or model. The message can be put back in the box from the error.
- Only what can be picked now is offered: AIs whose CLI is installed and signed in, the models the CLI lists, and the effort levels of the model. A chosen model that the CLI no longer lists gives way to the CLI's default, on show before anything is sent.
- Pickers include Claude Code, Codex, Antigravity, Gemini CLI and registered providers. Show effort only when the selected model supports it. Keep the provider's display name verbatim, falling back to the exact wire value. Never substitute a global scale.
- Each device remembers the last choice for each provider and applies it to new chats, including full access. The AI last switched to is the one new chats start with.
- A message never gives a chat more access than it has. Only a change to the setting does, so a device with an old view cannot bring back full access.
- With no model or effort picked, the composer names the CLI's own default and sends it. A chat that began elsewhere, such as an imported one, keeps the model it has. Codex keeps that model for the conversation, so Gomsoon records and shows it once the conversation starts.
- Codex has a full access mode: no sandbox and no Codex permission prompts, so it uses the network and changes any file. In its other modes Codex has no network and writes outside the workspace only to the temporary folders, even when the Codex config file allows more. Default permissions and Plan go further only when the user approves, and Auto-review when the reviewer of Codex does. Live web search is for full access too: the other modes search cached results, unless the Codex config turns search off. Command rules in the Codex folder that let a command run outside the sandbox still apply, and so do MCP servers that the Codex config lets run without approval.
- If a custom `codex exec` command includes `--sandbox` or `-s` as a separate argument, its sandbox and approval flags take precedence over the chat mode. Outside full access, Gomsoon still appends settings that disable network access and extra writable roots for the workspace sandbox and limit web search to cached results or none.
- When an account switch leads to an account that does not have the chosen model, the turn stops and names the model and the account. No other model answers in its place.
- The panels open above the message box on a wide screen and from the bottom edge on a phone.

## Agent tools

Agents with Gomsoon MCP integration get an MCP server with tools for agents, workspaces, providers, permission requests, and terminals. It is added next to the MCP servers the user has configured. An agent can start an agent on another provider, and gets a message in its own chat when that agent finishes, fails, or needs input.

- A new agent runs in its caller's access mode or a stricter one, and full access is the least strict. In plan mode the tools can only read.
- Google Helper confirmation forms in Codex, Claude Code, and Antigravity always ask the user, even in auto mode, full access, and scheduled runs. Only Allow once and Deny are available. A tool grant never answers a form. Local confirmation sockets trust processes running as the same OS user.
- An agent answers ordinary permission requests of every agent below it, whoever started the turn, but not its own and not those of other agents.
- An agent may archive any chat.
- There is no limit on the number of turns agents start on each other. A message from Gomsoon never creates a new wait, so reports alone cannot go back and forth: a new exchange needs an agent to send a message. A failure in a turn that such a message started is not reported again while the task stays open.
- Agent tools run in the daemon, outside the Codex sandbox. Gomsoon asks before each change in the modes that ask, and in every Codex mode but full access. In Auto the reviewer of Claude Code checks these calls, while Antigravity chats ask. With permissions bypassed they run without asking.
- The tools can be turned off in Settings on the Instructions & tools page, or with `agentTools.enabled` in the daemon config.
- The sidebar shows a chat that an agent started indented under the chat that started it.
- Read tools, such as listing chats and reading a terminal, need no approval in any mode. This also applies to `notify_user`.
- An additional Claude account gets the user's own MCP servers without the secrets Gomsoon can recognise. A server with one in its arguments is left out.

## Worktree workspaces

A workspace can be a new git worktree of a repository, so that agents work on the same repository without touching each other's files.

- The sidebar shows a repository once, with a header for each branch and its chats under it. A folder without git is shown as before. The chat header shows the repository and the branch.
- "New worktree" in the repository's menu makes a new branch, from the remote's default branch unless another is chosen, or checks out an existing one. A branch that is already checked out opens that folder instead. A new branch without a name gets a random adjective and the name of a national capital, such as `quiet-seoul`.
- For a new branch Gomsoon named, the first message saved in the worktree starts a single naming attempt. Gomsoon asks the same provider account for a short English branch name using only the message text. A failed attempt, an empty prompt or an invalid name leaves the original in place. There is no retry on another account or in a later chat.
- Only the original branch, still checked out at its starting commit with no sign of a push, can change. Gomsoon checks local records and the branches at each configured fetch and push destination. If a check fails it keeps the name. A push with no surviving record, such as a deleted remote branch or a push under another name, cannot always be detected. Name collisions get `-2`, `-3` and so on. The workspace label follows the branch only if it still has the original name. The folder stays put. Typed names, existing branches and worktrees from older versions are left alone.
- Worktrees go under `worktrees/` in Gomsoon's data folder. The repository's git hooks do not run while one is made.
- Ignored files listed in `.worktreeinclude` at the top of the repository are copied into a new worktree.
- `gomsoon.json` can list setup commands, as `{"worktree": {"setup": ["pnpm install"]}}`. They run in a terminal of the new workspace, and only after the user has allowed that list for that repository. A changed list is asked about again.
- Before deleting a worktree, Gomsoon offers to run the commands in `{"worktree": {"teardown": ["docker compose down"]}}` in `gomsoon.json`. Choose whether to run or skip them, then confirm. Running approves that exact list for agent archives in the same repository. Setup approval is separate. Agents skip unreadable or unapproved lists, even with `force`.
- Cleanup runs in the worktree, in order, in separate shells with a shared one-minute timeout. A failure stops the list and leaves the folder and workspace in place. Choose whether to keep the folder or delete it without retrying. An agent cannot override this decision. If cleanup has already started, retrying the archive does not run it again.
- Archiving a worktree that Gomsoon made deletes its folder and archives its chats. The branch stays. When files are not committed, commits are not on any remote, a merge or rebase is unfinished, the folder holds a submodule or another repository, or chats or terminals are running there, the app first lists what would be lost or stopped. Nothing new can be started in a folder while it is being removed. Ignored files are deleted with the folder and are not listed. Commits that nothing but the worktree still referred to, including edits a stopped rebase had set aside, are kept under `refs/gomsoon/kept/`. A commit whose content is already on the remote, such as after a squash merge, does not count.
- A folder whose state git cannot tell, a locked worktree, or a folder holding a repository that worktrees elsewhere depend on is kept.
- A worktree that Gomsoon did not make can be opened. Archiving it only takes it off the list, and its folder is never deleted.
- Paired devices can do all of this.
- Agents do it with `create_workspace` and `archive_workspace`. Archiving fails when something would be lost or stopped, unless the agent passes `force`, which needs no approval of its own. When approval is required, the card for a forced archive lists what would be lost or stopped, and allowing it covers only that. A locked worktree is kept even then. If a plugin tool is still working in the folder or a subfolder, deletion must wait for it to finish or the plugin to stop, even with `force`.

## Schedules

A schedule is a saved prompt with its folder, provider, model, effort, and access mode, run on a cron expression in a chosen time zone. Each run is a new chat.

- A new schedule starts with the reviewer of its CLI deciding, since nobody may be there to answer: Auto or Auto-review. Gemini CLI has none, so it starts in Default and a run waits for answers.
- An Antigravity schedule in Auto, and a Codex schedule without full access, wait for approval when an agent tool needs to make a change, even when nobody is at the Mac.
- A Codex schedule can use full access. Its runs have no sandbox and no Codex permission prompts, and start whether or not anyone is at the Mac. Through the agent tools, only an agent in a full access chat can set one up, resume it, start it, or change its settings and leave it in full access. Narrowing the mode applies from the next run. The chat of a run that is already going keeps its own mode, also after the run, until someone changes it there.
- An optional run limit and end date complete a schedule. A completed schedule cannot be edited, paused, resumed, or run.
- Run once also works while a schedule is paused, counts toward the run limit, and leaves the next scheduled time where it is. One schedule never has two runs at the same time.
- A run's chat is archived when the run ends, unless the schedule turns that off.
- The history keeps each run's start, end, result, and chat.
- Paired devices can do everything with schedules that the Mac can.
- The app has a Schedules screen with the active and ended schedules, their settings, and their run history. The list adds one line to a schedule whose last run failed, or is waiting for an answer or an account quota. A run opens its chat, and an archived chat can be restored there.
- When the saved schedules cannot be read, the screen says so. They come back without a restart once the folder can be read.
- The time is picked from a few common patterns or written as a cron expression, with the next runs shown while editing.
- The Mac app can be set to open at login. It then runs schedules without opening a window. Quitting the app (`⌘Q`) stops the daemon by default unless `Keep daemon running after quit` is enabled (in which case `Quit and Stop Daemon` stops both).

## Notifications

The Mac app notifies when an agent finishes, fails, or waits for permission, and when an agent sends its own message with the `notify_user` tool. Picking a notification opens its chat.

- Settings has a Notifications page with one switch for all of them, one for each event, one for agent messages, one for plugin messages, a **Phones** section with each paired phone's **Only when away from Mac** switch, and a test button. Finished starts off; the others start on. Turning an event off does not affect `notify_user`, and turning Mac notifications off does not disable the paired phones' switches.
- Nothing is said about a chat that is on screen: its window is visible and focused, and there was input in the last three minutes.
- A chat another agent started is reported to that agent. The user hears about it only when a permission request is still open after a minute.
- A permission request that arrives while its chat is on screen is reported later if it is still open once the chat has been left.
- A turn that waits for an account quota is not reported while it waits; it is reported when it finishes or fails.
- A scheduled run is reported once, by its result. A run that failed before it had a chat opens its schedule. A run the user stopped is not reported.
- Notifications carry the start of the reply or the command that waits for permission, so they can show on a locked screen. macOS can hide previews there.
- `notify_user` takes a title of up to 160 characters and a body of up to 500, needs no approval, and works once a minute for each chat. It answers `sent`, or `suppressed` with a reason. When the notification could not be delivered it returns an error, including when macOS has not allowed Gomsoon to send notifications and when the daemon runs without the Mac app.
- Quitting the app removes its notifications from Notification Center.
- While the Mac app shows another host, picking a notification only brings the app forward.

### On a paired Android phone

- The app asks once after pairing whether to turn notifications on. Each phone has its own Notifications page with the same switches as the Mac plus **Only when away from Mac** (on by default), which change nothing on the Mac or on other phones.
- They arrive while the app is closed and the phone is locked. Tapping one opens its chat.
- With **Only when away from Mac** on, the phone stays silent while the user is actively using the Mac (input within the last three minutes and screen unlocked), even if Mac notifications are turned off or blocked, and alerts emitted during that time are not replayed later when the user locks the Mac, lets it sleep, or quits the app. When the Mac is locked or idle for three minutes — or when **Only when away from Mac** is off — the phone rings at once. **Test notification** always sends to the phone that requested it.
- Opening a notification or its chat on the Mac, or answering the permission request, removes it from the phone.
- A phone that was offline gets what it missed once it is back, each once and without what has been opened since. Google keeps messages for up to four weeks and drops them all when more than 100 are waiting; the phone then says that it missed many.
- Unpairing a phone stops its notifications and removes the ones it shows.
- Neither the relay nor Google can read a notification. They see the phone's address at Google, when a message is sent, its rough size, and whether it shows something or takes something back.
- When the Mac or the relay is offline, sending is tried again for about two minutes and then given up.
- Google may give the phone a new address while the app is closed. The phone then asks the user to open the app, which tells the Mac.
- Android delivery needs Google Play services. Paired browsers get no phone alerts.

### On a paired iPhone

- With Apple push configured, the phone offers alerts after pairing. Declining leaves chats usable.
- The default preview says "Review needed" and "Tap to open Gomsoon." All alert types use the same text. Apple receives the device token and the encrypted envelope, never the chat text or command.
- A tap opens the linked conversation after checking the pairing. It cannot answer a request. Real locked-device delivery is tracked in #245.

## Sharing from another Android app

- Gomsoon is in the Android share menu for text, a link, or one or more photos. Videos and other files are not accepted.
- A share opens one screen with the photos, a message box holding the shared text, the paired Mac with its connection, and the chats, newest first. No chat is chosen in advance. **New chat** goes to Recents unless the user picks a project.
- **Add to draft** puts everything into the draft of the chosen chat and opens it. An unsent draft stays, and the shared text goes below it. The agent gets nothing until the user sends the draft. In an existing chat the photos upload to the Mac at once, as with the attach button; in a new chat they upload with the first message.
- Another share before **Add to draft** joins the same screen. The message and the chosen chat stay. Each photo can be removed. Cancel, or Back, discards everything on the screen.
- While no Mac is paired or the Mac is offline, the content waits on the phone, also after the app is closed. **Add to draft** works again once the Mac is connected. It is also off while the AI of the chosen chat does not accept photos, and when the chosen chat or project is gone.
- What could not be taken is named with the reason: a photo the other app no longer lets Gomsoon read, a file that is not a photo, a file over 50 MB, more than 100 files, a text over 100,000 characters, or a full phone.
- Each share is added once. Reopening the app from the launcher or from the recent apps does not bring it back.
- Photos that are already in a draft follow the rules of the attach button: until they are sent, closing the app drops them and keeps the text.

## Plugins

A plugin is a program the user adds to the daemon from a folder or a GitHub repository. It can register a coding provider, give agents tools, add screens, cards and commands to the app, answer them, react to agent and schedule events, keep data, list agents, workspaces and providers, start agents and send notifications. [The guide](../packages/plugin-sdk/README.md) describes how to write one.

- Plugins are trusted code. They run with the user's access; Gomsoon does not sandbox them.
- A switch turns all plugins on or off. It is off until the user turns it on, and installing from the app turns it on after the user confirms.
- A GitHub plugin stays at the commit that was installed. An update shows the new commit and installs that commit only.
- Paired devices manage plugins like the Mac does. Agents manage them with the `gomsoon plugin` command.
- A plugin that fails, hangs or exits does not stop the daemon; Settings shows its error.
- A plugin can add screens with a sidebar row, a settings screen, cards and custom tool card renderers in a chat, right workbench dock tabs, collapsible floating overlays, workspace-row sidebar status badges, controls and attachment sources in the message box, and commands with shortcuts.
- A plugin can register timeout-guarded intercept hooks (`beforePromptSend`, `beforePermissionPrompt`, `beforeToolDisplay`); `beforePermissionPrompt` may deny or attach warning notes but never auto-approve, and stalled hooks fail open/safe so chat turns never hang. `gomsoon plugin dev <id>` watches an installed folder plugin and reloads backend and UI changes on save.
- Its UI code runs only after the user allows it on that device, inside a sandboxed iframe communicating over an allowlisted RPC bridge.
- Turning a plugin off, removing or updating it changes every connected device without a reload. An open screen says what happened.
- A card is shown in the chat that asked. Of two answers, the first one counts.
- Shortcuts are per device. Gomsoon's own come first, then the plugin installed earlier, and the user can change any of them under Settings → Keyboard shortcuts.

## Personal Macs

Mac desktop clients can pair with several Macs through the encrypted relay. In Settings → Remote access, expand Share this Mac to get a single-use link. On the client, Add Mac shows the name, relay and fingerprint for review before connecting. Pair only trusted computers. Disconnect pauses this client, Forget Mac removes its saved connection, and removing a device on the host revokes access.

Each sidebar tab lists one computer’s projects. Other Macs stay connected for approvals. Opening an alert selects the originating computer and chat. After reconnection, report new outstanding requests separately and group newly finished chats by Mac. Keep unsent offline text as a draft. Never submit it automatically.

New projects use the preferred Mac or ask each time when more than one computer is saved. Changing computers clears the chosen folder. Never silently substitute another computer for an offline selection. Existing chats and moves stay on the original computer. The host must stay awake and run its daemon. Pairing changes neither power management nor quit preferences.

## Later milestones

- Local Wi-Fi (LAN) and direct HTTPS/WSS URL connections without relay
- Windows and Linux desktop builds
- Google Play and Apple App Store releases

### Follow-ups during a chat turn

Steer sends instructions into a running chat. Queue saves them on the host for later.
All paired devices see the same pending items, edits, removals and preferences.
Use the Follow-ups control next to the model to choose the default action and send key.
On mobile, Enter always inserts a newline, even with suggestions open. Tap Send, Steer or Queue to submit.
On desktop, Return steers and Command-Return queues by default. Shift-Return and Option-Return
insert a newline. With Command-Return as the send key, Return inserts a newline and
Command-Option-Return takes the other action. On non-Mac keyboards use Control for Command.

Compatible pending messages travel together in order, including when a new Steer arrives.
Stop and errors pause the queue until Resume or another message. A steer during a quota
wait joins the retry. Steering while a permission request is open denies that request.
Queue leaves it open. If live input is unavailable, the host stops the current turn
and continues the conversation in a replacement turn. An uncertain delivery is flagged
instead of being retried automatically.
