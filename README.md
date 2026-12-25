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
  <strong>Go to bed. The work goes on.</strong>
</p>

<p align="center">
  Run Claude Code, Codex, Antigravity, and Gemini CLI side by side on your Mac. When an account hits its limit, the chat moves to your next account or waits for the reset, and you answer from your Android phone.
</p>

<p align="center">
  <a href="https://gomsoon.com/download/">Download for Mac</a> ·
  <a href="https://gomsoon.com/download/#android">Android APK</a> ·
  <a href="https://github.com/gomsoon-org/gomsoon/releases/latest">GitHub Releases</a> ·
  <a href="https://gomsoon.com/">Website</a> ·
  <a href="https://gomsoon.com/features/">Features</a>
</p>

<p align="center">
  <img src="packages/website/src/assets/screens/d-seat.webp" alt="Gomsoon desktop app showing a Claude Code chat that switched from the Work account to the Personal account at a quota limit, next to a workspace diff" width="100%">
</p>

Gomsoon is a free, open source Mac and Android app for running local AI coding agents. It uses the command line tools and accounts you already have on your Mac, keeps chats going across quota limits, and lets you check progress and approve permissions from your phone over an end-to-end encrypted relay.

## What Gomsoon does

<table>
  <tr>
    <td width="45%" valign="middle">
      <h3>Accounts and quota limits</h3>
      <p>
        Add accounts for Claude Code, Codex, Antigravity, or Gemini CLI in priority order, and set a different order per repository or workspace when you need one. When an account runs out of quota or its login expires, the chat continues on the next account. When every usable account is out of quota, Gomsoon waits for the earliest reset and resumes.
      </p>
      <p>
        You can turn off switching and waiting per provider. For Antigravity, you can add personal Google accounts, and switching starts a new session with recent messages and work in progress. If the next account does not have the model you picked, the turn stops and tells you; it never switches models on its own.
      </p>
    </td>
    <td width="55%" align="center">
      <img src="packages/website/src/assets/screens/d-accounts.webp" alt="Providers and Accounts settings showing three Claude Code accounts in priority order: Work on cooldown, Personal active, and Studio ready" width="100%">
    </td>
  </tr>
  <tr>
    <td width="45%" valign="middle">
      <h3>A folder for every branch</h3>
      <p>
        Give each task its own git worktree so several agents can work on one repository without touching each other's files. Gomsoon copies ignored files listed in <code>.worktreeinclude</code>. With your approval, it runs setup commands from <code>gomsoon.json</code> in a new worktree and cleanup commands before deleting one.
      </p>
      <p>
        Agents also get built-in MCP tools to create worktrees, start other agents (even on another provider), and hear back when one finishes, fails, or needs input.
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
        Scan a QR code once in Settings to pair the Android app. From your phone, you can follow chats, read diffs, answer permission prompts, manage schedules and worktrees, and use terminals.
      </p>
      <p>
        Relay traffic between your Mac and phone uses end-to-end encryption (Noise_NK X25519 and ChaCha20-Poly1305). The relay only forwards encrypted frames and cannot read them, and push notifications are encrypted separately before passing through Firebase Cloud Messaging. Accounts, API keys, profiles, and pairing stay on the Mac.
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
        Save a prompt with a folder, provider, model, effort, access mode, and cron expression in your chosen time zone. Each run starts its own chat, keeps its history, and follows the same account fallback and quota waiting.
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

### Also included

- Read uncommitted or full-branch diffs and use a PTY terminal in the same view as the chat. Terminals keep running when you move between Mac and Android.
- Pick the model, access mode (Ask, Plan, Auto, or Full access for Codex), and effort (for Claude Code and Codex) in the composer, and attach images or files. Auto runs tools without asking, except Codex runs in a sandbox and Gomsoon asks before its built-in agent tools make changes outside it.
- Get notifications on macOS and paired Android phones when an agent fails, waits for permission, finishes (optional), or calls `notify_user`.
- Import open sessions from Claude Code, Codex, and Antigravity in one step and continue them under their project folders.
- Press `Command+K` to find chats, actions, and settings. Pinned chats and project order stay synced between Mac and Android.

See [gomsoon.com/features](https://gomsoon.com/features/) for the full list and [gomsoon.com/faq](https://gomsoon.com/faq/) for common questions.

## Getting started

### Prerequisites

Install and sign in to at least one supported coding agent CLI on your Mac:

- Claude Code (`claude`)
- Codex (`codex`)
- Antigravity (`agy`)
- Gemini CLI (`gemini`)

You do not need new accounts or separate API keys. If you plan to use several accounts with one provider, check that its terms allow it.

### Install on Mac

1. Download the DMG (Apple silicon or Intel) from [gomsoon.com/download](https://gomsoon.com/download/) or the [latest GitHub release](https://github.com/gomsoon-org/gomsoon/releases/latest).
2. Open the DMG and drag Gomsoon to Applications.
3. Open Gomsoon and add a workspace folder to start a chat.

### Pair your Android phone

1. Download the APK from [gomsoon.com/download/#android](https://gomsoon.com/download/#android) or the [latest GitHub release](https://github.com/gomsoon-org/gomsoon/releases/latest) and install it on your phone.
2. On your Mac, open Settings and then Remote access to show the pairing QR code.
3. In the Android app, choose Pair with Mac, scan the QR code, and confirm. After pairing, the phone reconnects on its own.

## Requirements

- Mac: macOS 13 or later (Apple silicon or Intel). Agents run locally on your Mac, so it needs to stay awake while they run.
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

- [v0.1 spec](docs/SPEC.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Writing a plugin](packages/plugin-sdk/README.md)
- [Self-hosting the relay](packages/relay/README.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)

## License

[Apache-2.0](LICENSE)
