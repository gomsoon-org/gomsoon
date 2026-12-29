---
title: "Shared tasks and conflicts"
intro: "See who can answer a request, where shared code runs and what happens if two people change the same file."
order: 62
---

## Run a small task first

Click **+** beside the shared project in the desktop sidebar and ask Codex to identify the command that runs the project’s tests. Use **Plan** to keep the task read-only. The run uses Linux on the host Mac. A command that needs Xcode or another macOS-only program will not work there.

Each run gets a separate working copy. Two requests in the same conversation can run at the same time. If one task depends on another, wait for the first change to land before you start the next.

## Handle a request

The person who started the task handles its tool approvals and can stop or retry it. If an additional network destination needs approval, the owner controls that permission. Only HTTPS and npm installs with a lockfile are supported. Approval lasts until restart. Retry the blocked task after approval.

## Review a conflict

Changes can apply to the host automatically in completion order. If two runs change the same lines, inspect held changes against the current file. The task author or owner can retry applying them or discard the held set. Both actions affect the entire set. Discard is permanent. Save any changes you need first.

Shared chats have history tools, `list_chats` and `read_chat`. They do not inherit the host’s private agent tools.
