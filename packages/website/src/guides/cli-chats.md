---
title: "Chat and provider commands"
intro: "List the models on this Mac, start a chat with a prompt and use the returned session ID to check progress."
order: 101
---

## Find IDs

```sh
gomsoon provider models
gomsoon provider models codex --json
gomsoon chat list --json
```

The first command prints the provider ID, model ID and label. Filtering by provider with `--json` returns its model list. Use an active, unshared project session’s `workspaceId` for a new task in the same checkout. Check that the workspace is registered. A folder path or a private chat’s temporary ID will not work.

## Run a task

Set `WORKSPACE_ID` to the actual ID first. This command starts a new chat and can use your provider allowance.

```sh
gomsoon chat run --workspace "$WORKSPACE_ID" --provider codex \
  --title "Test plan" --mode plan --json \
  "Identify the test command. Do not change files."
```

The response contains `sessionId`, `turnId` and `session`. Check `session.mode` for the effective permission setting. Save the session ID as `CHAT_ID`. See [permission labels and CLI values](/docs/permissions/) before changing modes. Use `--model` and `--effort` only with values supported by the provider. To pipe a multiline prompt, use `--prompt-stdin` instead of the final argument.

## Inspect and rename

```sh
gomsoon chat inspect "$CHAT_ID" --json
gomsoon chat rename "$CHAT_ID" "Checkout test plan"
```

Inspect returns the session object. The rename command changes the title. Treat raw chat JSON as private because it can contain messages and tool output.

## Archive only the version you inspected

Read the current `revision` from inspect and set `REVISION` to that number. Check that the chat is idle and you intend to archive it.

```sh
gomsoon chat archive "$CHAT_ID" --if-revision "$REVISION"
```

If the chat changed, inspect it again before deciding what to do. Omitting `--if-revision` can stop a running task and archive its chat without asking.
