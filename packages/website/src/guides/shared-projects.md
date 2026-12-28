---
title: "Shared projects"
intro: "Experimental · Share a project between trusted Macs. Members can read chats and use their own Codex sign-in for shared tasks."
order: 60
---

## Before you invite anyone

1. Arrange a compatible signaling server. There is no default endpoint. Finish any running tasks and quit Gomsoon. If the daemon stays running after quit, use Quit and Stop Daemon. Set `GOMSOON_TEAM_SIGNALING_URL` to its secure address (for example, `wss://team.example.org/signal`) in the launch environment of both desktop apps, then start Gomsoon.
2. Keep the host Mac awake and online. The Macs need a direct connection. The signaling service sets up the connection but cannot relay project files if it fails.
3. Finish private tasks and pause automations. Select Share… and review files, command output, attachments and chat history, including archived conversations. Sharing includes future chats and worktrees.

> Only share with people you trust. History can contain secrets. Members can save permitted files, and ending access cannot recall those copies.

## Connect the two Macs

1. After reviewing the scope, confirm and choose Start sharing. The host may need to download a Linux image.
2. Under Manage members, choose Invite another member and Copy link. Send it privately. The link works once and expires after 24 hours.
3. On the second Mac, open the invitation, enter your name and choose Request access. Compare the six digits over a separate channel. The owner should approve only a matching request.

## Run a task together

1. Choose Open team chat. Reading does not require a provider login. To run a task, open Your account and read the sign-in notice.
2. The host administrator can access this sign-in. Only if you trust them, choose I trust this host when prompted, then Sign in to Codex and follow the browser prompt. You’ll need to sign in again after a host restart.
3. Shared tasks run in Linux without macOS tools. Changes can apply automatically to the host. Review conflicting changes with the owner. If you hit a usage limit, retry after reset or cancel the task.

> The personal account order and automatic retry settings described elsewhere apply to private work. Shared tasks currently use Codex.

## Manage access after the first task

Review [invitations and file permissions](/docs/team-access/) before adding another member. If two people edit the same file, see [shared tasks and conflicts](/docs/team-runs/).
