---
title: "Rewind a conversation"
intro: "Return to an earlier prompt and understand which providers can also change files on disk."
order: 45
---

## Before you rewind

Check the provider and save any manual edits you want to keep. Rewinding a Claude Code checkpoint can replace files you changed yourself. Gomsoon cannot undo that file restore.

## Edit an earlier request

1. Wait until the chat is idle. Hover over your own message on desktop, or look below it on Android.
2. Choose **Rewind to here**. Read the confirmation to see which files or messages will change.
3. The prompt and its attachments return to the composer. Edit the prompt and review the working tree before you send it again.

## What changed?

**Codex app-server** rewinds only the conversation. Files remain as they were. Choose **Undo rewind** before sending the next message if you want the old conversation back.

**Claude Code** restores files covered by its checkpoint when one was recorded — check the [diff](/docs/terminal/) afterward. For interrupted, failed, or recovered turns without a file checkpoint, Claude Code rewinds only the conversation and offers **Undo rewind** until you send another message.

If the control is missing, the message lacks a proven restore point (for example across an unmatched gap). Starting a [handoff](/docs/handoff/) keeps the current files.
