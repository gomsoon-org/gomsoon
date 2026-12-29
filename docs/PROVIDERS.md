# Provider coverage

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

- [ACP configuration](https://agentclientprotocol.com/protocol/v1/session-config-options) describes dependent options. Discovery uses a temporary session. Metadata without a writable selector does not establish that a setting can be changed.
- [OpenCode](https://opencode.ai/docs/acp/), [fx](https://fx.sh/docs/using-fx/acp/reference), [Copilot](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) and [Hoplite](https://hoplite.sh/docs/cli/acp) document their command paths. The Muse integration uses the SDK pinned in the daemon.
- Catalog, permission, attachment, tool, cancellation and session recovery checks live in the daemon provider and chat suites. The relay suite exercises client reconnects. These tests use local peers. A passing fixture does not certify an installed CLI, account availability or every model.
- Account management and subscription usage require a separate vendor API. A token count is not a quota reading. Do not infer account switching, login scope or usage support from an ACP model list.
- Use the [provider ticket checklist](agents/issue-tracker.md#provider-tickets) for new integrations and changes. Record any unresolved capability with its evidence.
