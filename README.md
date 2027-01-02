<p align="center">
  <img src="assets/app-icon.svg" width="72" height="72" alt="Gomsoon logo">
</p>

<h1 align="center">Gomsoon</h1>

<p align="center">
  <a href="https://github.com/gomsoon-org/gomsoon/releases/latest">
    <img src="https://img.shields.io/github/v/release/gomsoon-org/gomsoon?style=flat&logo=github" alt="Latest release">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-Apache%202.0-2da44e?style=flat" alt="Apache 2.0 License">
  </a>
  <a href="https://gomsoon.com/download/">
    <img src="https://img.shields.io/badge/platforms-macOS%2013%2B%20%7C%20Android%207%2B-4a3a86?style=flat" alt="Supported platforms: macOS 13+ and Android 7+">
  </a>
  <a href="https://gomsoon.com/">
    <img src="https://img.shields.io/badge/website-gomsoon.com-d4891c?style=flat" alt="gomsoon.com">
  </a>
</p>

<p align="center">
  <strong>Run coding agents on your Mac. Pick up the same chat on Android.</strong>
</p>

<p align="center">
  Use Claude Code, Codex and other agents side by side. Give each task its own Git worktree, then review the diff from your desk or your phone.
</p>

<p align="center">
  <a href="https://gomsoon.com/download/">Download for Mac</a> ·
  <a href="https://gomsoon.com/download/#android">Android APK</a> ·
  <a href="https://github.com/gomsoon-org/gomsoon/releases/latest">GitHub Releases</a> ·
  <a href="https://gomsoon.com/">Website</a> ·
  <a href="https://gomsoon.com/docs/">Docs</a> ·
  <a href="https://gomsoon.com/features/">Features</a>
</p>

## Start your first chat

1. On an Apple silicon Mac running macOS 13 or later, install and sign in to a supported agent CLI.
2. Open Gomsoon and check **Settings → Providers & Accounts**.
3. Choose **Add workspace folder**, select a project and click **+** beside it. Ask the agent to find the test command without editing any files.

[First chat guide](https://gomsoon.com/docs/) · [Pair an Android phone](https://gomsoon.com/docs/android/) · [Supported agents](https://gomsoon.com/docs/providers/)

## Make the most of every account

For private chats with Claude Code, Codex, Antigravity or Gemini CLI, set the account order in **Settings → Providers & Accounts**. Override it for a repository or workspace. If one account reaches its limit, Gomsoon tries the next. When all usable accounts run out, it waits for the earliest reset and resumes. You can turn switching and waiting off separately.

Open **Usage** to pin limits and compare history. If recent readings suggest you’ll run out before reset, Gomsoon estimates how long you have left. Changing the display order here leaves routing unchanged.

![Claude Code accounts in priority order with Work on cooldown and Personal active](packages/website/src/assets/screens/d-accounts.webp)

Antigravity can start a new session with recent context and partial progress. If the selected model is unavailable, the task can stop. [Account order](https://gomsoon.com/docs/accounts/) · [Usage history](https://gomsoon.com/docs/usage/)

Open **Settings → Providers & Accounts** on your Mac or paired Android phone to update agent CLIs on the Mac. Gomsoon checks for new versions at startup and hourly. Choose **Update** to start immediately, even during a chat. Gomsoon does not restart running agents. Expand **View all CLI versions** to see missing tools and installations that need a manual update. Supported installations include native Claude Code, recognized Homebrew installations and global npm installations of Claude Code, Codex and Gemini CLI.

## Work across agents and devices

Ask one agent to have another review a diff. The result comes back to the original chat. To hand off an idle project chat, send `/handoff`. The new chat keeps the checkout and gets a numbered title.

![An agent reports back to the chat that started it](packages/website/src/assets/screens/d-agents.webp)

<table>
  <tr>
    <td width="45%" valign="middle">
      <h3>A folder for every branch</h3>
      <p>
        Click <code>+</code> beside a Git repository to open a new chat. Gomsoon creates a worktree when you send the first message. To work in the main checkout instead, choose <code>Main folder</code> above the message box before sending. Gomsoon copies ignored files listed in <code>.worktreeinclude</code>. With your approval, it runs setup commands from <code>gomsoon.json</code> in a new worktree and cleanup commands before deleting one.
      </p>
      <p>
        With the built-in MCP tools, agents can create worktrees and start other agents, even across providers. The parent agent gets a message when a child finishes, fails, or needs input.
      </p>
    </td>
    <td width="55%" align="center">
      <img src="packages/website/src/assets/screens/d-branch.webp" alt="Gomsoon sidebar grouping chats under separate git worktree branches of one repository" width="100%">
    </td>
  </tr>
  <tr>
    <td width="45%" valign="middle">
      <h3>Answer from your phone</h3>
      <p>
        Scan the QR code on your Mac to pair your Android phone. Read a diff before approving a command. Open Activity to see which chat is using a device or browser tab. You can also reply to chats, use terminals, and manage schedules and worktrees.
      </p>
      <p>
        Your Mac and phone encrypt traffic end to end. The relay cannot read your messages. Your Mac encrypts push notifications separately. The hosted relay forwards them to Firebase Cloud Messaging. Account details, API keys, profiles, and pairing settings stay on your Mac.
      </p>
    </td>
    <td width="55%" align="center">
      <img src="packages/website/src/assets/screens/m-release.webp" alt="Gomsoon Android app showing a permission prompt for git push with Allow once, Allow exact command, and Deny buttons" width="240">
    </td>
  </tr>
  <tr>
    <td width="45%" valign="middle">
      <h3>Scheduled runs</h3>
      <p>
        Choose a folder and save a prompt with a cron schedule and time zone. Set the provider, model, effort, and access mode for the job. Each run has its own chat history and follows the same rules as a manual run for switching accounts and waiting for quota to reset.
      </p>
      <p>
        You can set the Mac app to open at login so schedules run even when no window is open.
      </p>
    </td>
    <td width="55%" align="center">
      <img src="packages/website/src/assets/screens/d-schedules.webp" alt="Schedules screen showing recurring agent jobs, next run times, and run history" width="100%">
    </td>
  </tr>
</table>

### Manage active work

- Use **Steer** to redirect a running task or **Queue** to save a follow-up. Archive completed chats and reopen them from **Show archived**.

- Read uncommitted or full-branch diffs and use a PTY terminal in the same view as the chat. Terminals keep running when you move between Mac and Android.
- Attach files and images in the composer. Pick the AI, its model and effort in one panel, and switch to another AI in the middle of a chat: it gets the conversation so far.
- Gomsoon automatically resumes chats that were running when it stopped. To choose which chats to resume, turn off **Settings → Daemon config → Resume chats on restart**. Reopen the list from **Chats to resume** in the sidebar.
- Open **Usage** and use the refresh icon on an account card to check just that account. **Refresh** at the top checks all accounts.
- Check the sidebar for **Running** (active turns and background subagents), **Quota wait** (waiting for a quota reset), **Needs you** (approval or a likely question), and **Failed**. Opening a **Done** chat clears its unread result across connected devices. Chats you have read or stopped show **Idle**.
- Get notifications on macOS and paired Android phones when an agent fails, waits for permission, finishes (optional), or calls `notify_user`.
- Import open sessions from Claude Code, Codex, and Antigravity in one step and continue them under their project folders.
- Press `Command+K` to find projects, chats, messages, actions and settings. Pinned chats and project order stay synced between Mac and Android.

See [gomsoon.com/features](https://gomsoon.com/features/) for the full list and [gomsoon.com/faq](https://gomsoon.com/faq/) for common questions.

## Share a project between Macs · Experimental

Invite a teammate to read the project history and continue a shared chat. Owners can let individual members run Codex against the host’s existing plan. Tasks run in separate Linux environments on the host Mac. If changes conflict, review them together before applying them.

The desktop apps handle connection setup. The Macs need a direct connection. Keep the host awake and online. **Only grant AI access to people you trust. Their tasks consume your plan without further approval.** Review files, past chats, attachments and command output before inviting anyone.

[Set up a shared project](https://gomsoon.com/docs/shared-projects/)

## Getting started

### Prerequisites

Choose an agent from the [provider setup and troubleshooting guide](docs/PROVIDERS.md). For example, install and sign in to one of these tools on your Mac:

- Claude Code (`claude`)
- Codex (`codex`)
- Antigravity (`agy`)
- Gemini CLI (`gemini`)

For other agents, open **Settings → Providers & Accounts → Catalog** on the Mac or a paired phone. Install required tools and configure credentials on the Mac. Check your provider's terms before adding multiple accounts.

### Install on Mac

1. Download the DMG from [gomsoon.com/download](https://gomsoon.com/download/) or the [latest GitHub release](https://github.com/gomsoon-org/gomsoon/releases/latest).
2. Open the DMG and drag Gomsoon to Applications.
3. Open Gomsoon and add a workspace folder to start a chat.

### Pair your Android phone

1. Download the APK from [gomsoon.com/download/#android](https://gomsoon.com/download/#android) or the [latest GitHub release](https://github.com/gomsoon-org/gomsoon/releases/latest) and install it on your phone.
2. On your Mac, open Settings and then Remote access to show the pairing QR code.
3. In the Android app, choose Pair with Mac, scan the QR code, and confirm. After pairing, the phone reconnects on its own.

### Reply to part of an answer

In a private chat, or a shared chat on a Mac where you have AI access, select text in an agent's reply with the mouse, or touch and hold it on a phone. Choose **Reply** in the bar that appears and write your answer under the passage. **Add to draft** marks the passage with a number and adds a matching numbered entry above the message box. Repeat this for other passages, then send everything as one message.

Before sending, click a number in the reply to highlight its draft entry, or click a draft number to jump back to the passage. Use **Edit** to change your answer and **X** to remove a comment while keeping the remaining numbers in sync. **Cancel** closes the editor and leaves the draft as it was.

### Ask a side question

Select text in an agent's reply and choose **Side chat** to ask a follow-up question while the main task keeps running. On desktop it opens beside the chat; on a paired phone it opens as a dialog. The side chat shares the main chat's folder and permission mode while keeping its turns and approvals separate. Choose **Quote in main** on a side answer to add it to the main draft without sending it automatically.

### Fork a chat

Open **More message actions** under any completed prompt or reply and choose **Fork from here**. Gomsoon creates a separate workspace (a new Git branch and worktree for a Git repository, or a copied folder otherwise) and copies the conversation up to that message so you can edit files and continue independently without disturbing the original chat.

### Open a report beside the chat

On your Mac, click an HTML file in a reply to open it in the side panel. The chat and message box stay in view. Each file gets a tab next to Diff and Terminal. Press Command+F after opening or clicking the report to search it. Click the chat first to search the chat instead. Choices in a [supported report](docs/answer-sheets.md#reports-with-choices) go straight into your draft.

### Open a web link beside the chat

On your Mac, click a web link in a private chat or a report to open the page in the side panel. The address is above the page. Click it to select and copy it, or type another one and press Enter. Hold Command and click to use your default browser instead.

Right-click a link to choose where it opens or to copy it. On an HTML file, the menu can also copy the path or show the file in Finder.

- Pages in the panel keep their own sign-ins, apart from your default browser and from Gomsoon.
- They cannot use the camera, microphone, location or notifications. Use **Open externally** for a site that needs them, or for a sign-in that opens a second window.
- To send every web link to your default browser, turn off **Open web links in Gomsoon** in Settings → Messages.

### Share to a chat from another Android app

In any app, open the share menu and choose Gomsoon. It takes text, a link, or one or more photos.

1. Check the photos and the message. Remove a photo with its ×.
2. Choose a chat or **New chat**, then tap **Add to draft**. The agent gets nothing until you send the draft. In an existing chat, the photos start uploading to your Mac right away.

Something else you share before you tap **Add to draft** joins the same screen. If your Mac is offline, everything waits on the phone until it is back.

### Open a file from a reply on Android

With both apps updated and your Mac connected, tap an underlined file link in a private reply to read it full-screen. This also works in earlier replies if the file is still there. Markdown images appear one below another. Tap one to enlarge it, then use Back to return to the chat.

The phone can preview self-contained HTML, PDF, common images, text and source files up to 50 MiB. HTML can run inline scripts. External resources and neighboring files are blocked. The file must be linked in the reply and stored in the workspace, Documents, Desktop, Downloads, Pictures or a temporary folder on your Mac. Shared chats do not open linked files. Use **Files** there to download a permitted copy.

## Rewind a chat

Hover over your message and choose **Rewind to here**. On a phone, the arrow appears below the message. The dialog shows what will change. The selected prompt returns to the composer with its attachments.

- Codex app-server rewinds the conversation only. Choose **Undo rewind** before sending another message to return to the previous conversation.
- Claude Code restores files covered by its checkpoint when one was recorded (which can overwrite manual edits and cannot be undone). For interrupted, failed, or recovered turns without a file checkpoint, Claude Code rewinds the conversation only and offers **Undo rewind** until you send another message.

The arrow appears when the chat is idle (or after a failed Codex or Claude Code turn) and Gomsoon has or recovers a supported restore point.

## Requirements

- Mac: Apple silicon and macOS 13 or later. Agents run locally on your Mac, so it needs to stay awake while they run.
- Android: Android 7 or later.

## Plugins

Plugins run on the local daemon and can add agent tools, screens, chat cards, commands, and composer controls across connected devices. Install one from a local folder or a GitHub repository, or write your own in TypeScript. Plugins stay off until you install one or turn them on in Settings, and GitHub plugins stay at the installed commit until you update them.

Install only plugins you trust. Plugins run with your access to files, programs, and the network, and setup commands in a GitHub plugin run when you install it. See [packages/plugin-sdk/README.md](packages/plugin-sdk/README.md) to write your own.

## Architecture and packages

Gomsoon runs a local daemon on `127.0.0.1:7420` (storing state in `~/.gomsoon`) that manages agent CLI processes, git worktrees, schedules, plugins, and PTY terminals. The Mac app, Android app, and web UI share one React frontend and connect to the daemon locally or through an optional end-to-end encrypted WebSocket relay.

| Package | Description |
| --- | --- |
| [`packages/protocol`](packages/protocol) | Shared TypeScript types and Zod schemas |
| [`packages/daemon`](packages/daemon) | Local HTTP and WebSocket daemon for agent providers, sessions, worktrees, schedules, plugins, terminals, and state sync |
| [`packages/relay`](packages/relay) | Optional WebSocket relay for end-to-end encrypted remote connections ([deploy guide](packages/relay/README.md)) |
| [`packages/web`](packages/web) | Shared React UI built with Vite |
| [`packages/desktop`](packages/desktop) | Electron macOS app |
| [`packages/mobile`](packages/mobile) | Capacitor Android wrapper |
| [`packages/plugin-sdk`](packages/plugin-sdk) | Types, guide, and examples for writing plugins |
| [`packages/website`](packages/website) | The `gomsoon.com` homepage, a static Astro site |

## Development

Building from source requires Node.js 22.23.4+ and pnpm 12.

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

## Documentation

- [User guides and troubleshooting](https://gomsoon.com/docs/)
- [v0.1 spec](docs/SPEC.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Writing a plugin](packages/plugin-sdk/README.md)
- [Self-hosting the relay](packages/relay/README.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)

## License

[Apache-2.0](LICENSE)
