---
title: "MCP tool reference"
intro: "Find the built-in tools available to private agents, what they can change and which IDs to use for follow-ups."
order: 103
---

## Start with a small request

Open **Settings → Instructions & tools** and check **Agent tools**. Gomsoon supplies an MCP server to the agents it launches. Try asking “List my workspaces and tell me which branch I’m on. Don’t change anything.”

Tool names below are the names presented by the server. A client may prefix them. Shared runs use [separate history tools](/docs/team-runs/).

## Agents

- `list_providers` returns providers, models, effort levels and modes. `get_usage` returns current limits without account names or historical readings.
- `list_agents` lists chats. Pass an `agentId` to `get_agent_status` for errors and approvals or `get_agent_activity` for recent messages and tool calls.
- `create_agent` takes a provider and a prompt. Optional fields include `workspaceId`, `title`, `model`, `effort`, `mode` and `notify`. Include all relevant context. The new agent cannot see your conversation automatically.
- `send_agent_message` takes an idle agent’s ID and a prompt. `cancel_agent` stops current work. `archive_agent` also removes the chat from active lists. Neither stops its child agents.

A parent in Plan mode cannot call `create_agent`. From a chat allowed to start agents, check that Codex is available and use these arguments for a read-only reviewer:

```json
{
  "provider": "codex",
  "mode": "plan",
  "prompt": "Review the current diff for missing tests. Report file paths and do not edit.",
  "notify": true
}
```

## Permissions and alerts

Use `list_pending_permissions` for requests from agents you started. `respond_to_permission` takes `agentId`, `requestId` and a decision of `allow_once`, `allow_session` or `deny`. Check the specific action before granting access. An agent cannot approve its own request.

`notify_user` sends a title and body subject to notification settings and a per-chat rate limit. A suppressed alert is not proof of delivery.

## Workspaces

- `list_workspaces` returns folders and branches. `create_workspace` can open a path or create a worktree with `worktree: true`.
- `rename_workspace` changes a display name. `set_session_title` changes the current chat title.
- `archive_workspace` can remove a checkout. Inspect uncommitted files and running tasks first. Ignored files can disappear even without force. Copy anything you need before removal.

## Terminals

Call `list_terminals` before opening another shell with `create_terminal`. Pass `terminalId` to `read_terminal` for recent output. `send_terminal_keys` enters text followed by named keys. Check the active process before sending input. `close_terminal` ends the shell and can stop work.

## Schedules

Use `list_schedules` to find an ID and `get_schedule` to inspect its prompt and recent runs. `create_schedule` requires `prompt` and `cron`. Use `update_schedule` to edit it. Each run starts a new chat and needs a self-contained prompt.

`pause_schedule` and `resume_schedule` control future runs. `run_schedule_once` starts one run. `delete_schedule` removes the job. Check the [schedule settings](/docs/schedules/) before starting unattended work.
