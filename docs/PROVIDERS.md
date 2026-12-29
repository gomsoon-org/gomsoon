# Provider coverage

## Connect on the Mac or a paired phone

The Mac launches the agent. Sign in there, even if you always chat from a phone.
For a first chat, choose a provider below the message box, check the model and access
mode, then send a short prompt. Choose **Ask** when you want to review tool requests.
Check the operation and its target before approving. Deny unexpected changes.

On either device, open **Settings → Providers & Accounts → Catalog**. Check the
Mac name above the search box. Search by agent name, review **Guide** if shown,
then choose **+ Add**. Only add software you trust. Registration can download and
run code immediately with your Mac account's access.

- **Added** means registered. For example, Gemini CLI appears even on a Mac without `gemini`.
- **Runner detected** means the Mac found `npx` (Node.js) or `uvx` (uv). The first launch can still need network access to fetch the package and a separate login.
- **CLI detected** means the executable was found. If missing, install it on the Mac and select **Check again** where offered.
- Disabling a catalog agent stops its active replies. Re-enable the same entry to keep its identity and history.

A paired phone can request a listed ID and enable or disable a catalog registration.
It cannot supply a new executable, arguments, environment or credentials through the catalog.
For an unlisted ACP server, use **Custom → Add agent** on the Mac. Enter a name,
executable and one literal argument per line. Keep secrets out of arguments.
[Custom agent settings](ARCHITECTURE.md#custom-acp-agents) are stored unencrypted on the host.
For a trusted plugin, open **Settings → Plugins** on the Mac and review the source and setup commands.
A [provider plugin](../packages/plugin-sdk/README.md) supplies its own agent implementation.
Version 1 supports streamed text, Ask permissions and cancellation. The plugin handles native resume.

## Host setup for the twelve integrations

The first ten have adapters on a fresh host. Add the last two from **Catalog**.
Use the provider's installer and complete any login in Terminal. The commands below
identify what Gomsoon needs. Gomsoon starts protocol servers itself.

| Agent | Host command | Setup or first check |
| --- | --- | --- |
| Claude Code | `claude` | Sign in, then scan the default CLI account in Providers & Accounts. |
| Codex | `codex` | Sign in and check the account under Codex / GPT. |
| Antigravity | `agy` | Check the default Google login or select a configured account. |
| Gemini CLI | `gemini` | Install the CLI and sign in even if the catalog already shows Added. |
| GitHub Copilot | `copilot --acp` | Run `copilot login`. |
| Mistral Vibe | `vibe-acp` | Run `vibe --setup`. Check that the separate ACP executable is on the host. |
| fx | `fx acp` | Install the [coding CLI](https://fx.sh/docs/getting-started/installation) and check its ACP command. |
| Muse Code | `muse serve` | Sign in and check that the installed CLI supports the server command. |
| OpenCode | `opencode acp` | Configure a backend on the Mac. Check the full backend/model ID. |
| Pi | `pi` | Configure credentials and a model in Pi. |
| Hoplite | `hoplite acp` | Run `hoplite login` and link the repository to a [Hoplite project](ARCHITECTURE.md#hoplite). It works on a cloud copy and cannot see unpushed edits. |
| Oh My Pi | `omp acp` | Configure a model in `omp`. Pi uses a separate login configuration and history. |

## Troubleshooting

- **No model list.** Check the command from the same Mac account that runs Gomsoon. Fix PATH or sign in, then refresh provider discovery. A custom agent can use its default model without publishing a list. Hoplite needs a pinned project to list models.
- **A setting is missing or rejected.** Select the model first. Pick an effort it offers. Image input, access modes, usage and resume depend on the integration. Do not assume a missing effort or speed control has a global equivalent.
- **Connection lost during a turn.** Reconnect to the same Mac and reopen the chat. Check the last reply and pending permissions before sending again. A cloud run can still be active. Stopping a turn does not undo completed edits.
- **An old chat cannot start.** Restore the same registration or plugin source. Check the selected account, profile and schedule before changing providers. The transcript and the agent's ability to resume a native session are separate.
- **An account reaches a limit.** Check account priority and fallback for Claude Code, Codex, Gemini CLI or Antigravity. For agents using their own host login, resolve the limit or change the login there.

## Model controls

The desktop and paired clients use the same model catalog and turn settings.
Schedules store the wire value. The picker uses the vendor's display name when supplied.
An effort change must be accepted before sending the prompt.
Manual compaction needs a context reading, an idle chat and the original session.

| Provider | Effort source and application | Manual compaction | Vendor-specific features to evaluate separately |
| --- | --- | --- | --- |
| Claude Code | Model catalog, CLI effort flag | Native command | Dynamic workflows |
| Codex | Model list and turn request | Thread compact operation | Thread goals |
| Gemini CLI | Writable ACP options when advertised | Advertised compress command | Generation budgets |
| Antigravity | CLI model labels and variant IDs | Advertised compact command | Swarm orchestration |
| GitHub Copilot | ACP configuration | Advertised compact command | Fleet and review commands |
| Mistral Vibe | ACP thinking selector | Advertised compact command | Voice input |
| fx | Model-specific ACP selector | Advertised compact command | Fast lanes |
| OpenCode | Model-specific ACP variants | Native command unless shadowed on version 1 | Side threads |
| Hoplite | ACP reasoning selector | Thread extension and run status | Cloud sandbox previews |
| Pi | RPC model thinking levels, checked with get_state | RPC compact | Session tree navigation |
| Muse Code | MSP tiers and turn options | Session compact and completion event | Media generation |
| Oh My Pi | ACP model and thinking selectors | Advertised compact command | Hash edits, plan confirmation and steering |
| User-registered ACP agents | Writable ACP options | Unverified slash commands stay unavailable | Agent-specific extensions |

## Pi

[Pi RPC](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/rpc.md) was tested with 1.12.0. Install `@earendil-works/pi-coding-agent` and run `pi` on the host to configure credentials. The picker lists configured models by name and stores provider/model IDs. Pi uses its host login, without account switching. Ask first uses a tool-call extension on every launch. Host extensions are trusted code, not sandboxed by this check. Interactive text and selection dialogs are cancelled. Use the host for those workflows. Unattended runs cannot grant tool requests. See [#101](https://github.com/gomsoon-org/gomsoon/issues/101) for Oh My Pi.

## Oh My Pi

Install [Oh My Pi](https://github.com/can1357/oh-my-pi#readme) on the host, run
`omp` there to configure a model, then add **Oh My Pi** from the agent catalog.
The host looks on PATH, then in `~/.local/bin` and `~/.bun/bin`. Existing
`omp acp` and `omp --mode acp` entries retain their IDs. Pi has a separate
command, registration and session history.

Checked against `@oh-my-pi/pi-coding-agent` 19.8.16. The host runs
`omp acp --approval-mode always-ask` in the workspace. Ask uses the ACP
`default` mode and forwards tool requests to the client. The host's tool
policies still apply. The CLI's Plan workflow needs separate confirmation
support. The desktop and paired clients share the same ACP settings,
image support, token readings and stored session IDs. Schedules use the
same host registration. Account switching and quota reporting are unavailable.

Run the daemon's `agent-catalog.test.ts` and `relay/relay.test.ts` for registration,
model and effort selection, approval, cancellation and reconnect coverage.
For a live check, send two turns to a configured model and verify that the
second loads the original session without repeating the first reply.

## Evidence and limitations

Run the [shared chat workflows](../CONTRIBUTING.md#provider-chat-workflows) alongside the daemon tests. `providers/upgrade.test.ts` boots twice with saved messages, accounts, schedules and profiles for the four original providers. `plugins/plugins.e2e.test.ts` covers plugin agents. The [catalog inventory](ARCHITECTURE.md#agent-catalog) explains how entries map to registrations.

- [ACP configuration](https://agentclientprotocol.com/protocol/v1/session-config-options) describes dependent options. Discovery uses a temporary session. Metadata without a writable selector does not establish that a setting can be changed.
- [OpenCode](https://opencode.ai/docs/acp/), [fx](https://fx.sh/docs/using-fx/acp/reference), [Copilot](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) and [Hoplite](https://hoplite.sh/docs/cli/acp) document their command paths. The Muse integration uses the SDK pinned in the daemon.
- Catalog, permission, attachment, tool, cancellation and session recovery checks live in the daemon provider and chat suites. The relay suite exercises client reconnects. These tests use local peers. A passing fixture does not certify an installed CLI, account availability or every model.
- Account management and subscription usage require a separate vendor API. A token count is not a quota reading. Do not infer account switching, login scope or usage support from an ACP model list.
- Use the [provider ticket checklist](agents/issue-tracker.md#provider-tickets) for new integrations and changes. Record any unresolved capability with its evidence.
