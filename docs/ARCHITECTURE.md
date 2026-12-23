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

Runs locally on `127.0.0.1:7420` by default and stores state in `~/.gomsoon`. Manages CLI processes (`claude`, `codex`, `gemini`, `agy`), scans local CLI session folders for import, runs PTY terminals, persists sidebar order and settings atomically, and keeps an outbound WebSocket connection to the relay while a device is paired or a pairing QR code is open. It uses the hosted relay unless another address is saved.

#### Agent tools

`src/agent-tools` serves MCP over Streamable HTTP at `/mcp`. The endpoint answers direct loopback requests without an `Origin` header, and it is not reachable through the relay. Each running turn gets its own token, passed to the CLI in its environment (Claude and Codex) or in the ACP session (Gemini CLI and Antigravity, when they accept HTTP servers); the token ends with the turn or when the chat is archived.

Features add tools with `AgentToolRegistry.register`, which returns a function that removes the tool again. A tool is treated as changing something unless it declares `access: "read"`.

Which chat waits for which turn, and the messages not yet sent, are saved in `agent-tools.json`. A message's ID is also the ID of the turn it starts, so it is delivered once across restarts, and it is never sent into a chat that is busy. Delivered means recorded in the chat: a turn that a restart interrupts is not run again, like any other turn. Messages for a chat that was stopped wait for its next turn.

Only `create_agent` and `send_agent_message` make one chat wait for another. A turn that a delivered message started can finish a task that is still open, but it adds no wait of its own, which is why two agents cannot keep waking each other without one of them sending something. A task that is still open survives a failed turn, so such a failure is reported only when the turn was not started by a delivered message.

### `packages/relay`

WebSocket relay that forwards encrypted frames between a daemon `route` and paired clients, and keeps no messages. Clients and daemons encrypt payloads end to end using X25519 and ChaCha20-Poly1305 with the daemon public key from the pairing QR code. It enforces per-route client limits and max payload sizes, limits connections, message rate, and bandwidth per route and address, and stops forwarding when a day's or month's transfer limit is reached. [`packages/relay/README.md`](../packages/relay/README.md) covers deploying it.

A paired device uses the same workspace, chat, diff, and terminal handlers as the local web app, so pairing a device lets it run code on the Mac. The daemon answers 403 for config, profiles, accounts, relay, and pairing routes, leaves provider accounts out of remote session state, trims transcripts and diffs to one relay frame, and pauses terminal output until the device acknowledges it.

### `packages/web`, `packages/desktop`, `packages/mobile`

`packages/web` builds the shared React app to `packages/web/dist`. `packages/desktop` loads that build inside Electron and manages the local daemon process. `packages/mobile` bundles the same `packages/web/dist` directory inside Capacitor. On Android 15 and later the app insets the page from the system bars and the keyboard itself.

## Chat attachments

Clients upload a file to the daemon in 96 KB chunks before the message is sent, then send the attachment ids with the turn, so an upload that breaks off resumes from the last stored byte. The daemon keeps each file under `~/.gomsoon/attachments/<chat>/<id>/` with owner-only permissions, drops uploads that were never sent after a day, and removes a chat's files after the chat is gone. Images go to each provider in its native image input (inline for Claude and ACP agents, up to a size limit; as a local path for Codex); every file is also named by its local path in the prompt.
