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

**Claude Code** can also restore files covered by its checkpoint. Check the [diff](/docs/terminal/) afterward.

If the control is missing, the message may predate checkpoint support or lack a recorded restore point. Starting a [handoff](/docs/handoff/) keeps the current files.
