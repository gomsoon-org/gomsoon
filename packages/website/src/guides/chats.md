---
title: "Find and resume chats"
intro: "Bring existing CLI work into Gomsoon, find a conversation or continue in a fresh chat."
order: 40
---

## Find work you started elsewhere

1. Open Settings → Import CLI sessions to scan active Claude Code, Codex and Antigravity sessions. Archived sessions are excluded.
2. Press Command K to find projects, messages, chats, actions and settings. Use Archived for chats you archived in Gomsoon.

![Active CLI conversations available to import](../assets/screens/d-import.webp)

## Reply to part of an answer

1. In a private chat, or a shared chat on a Mac where you have AI access, select text in an agent's reply. On a phone, touch and hold the text, then drag the handles.
2. Choose **Reply** and write your answer under the passage. Press **Add to draft**, or Command Enter on a Mac.
3. Repeat for other passages. Each passage gets a numbered marker that stays in sync with its numbered entry above the message box, where you can jump between them, edit your answer, or remove a comment. Send them together as one message.

> Text in an open reply editor is not saved. Add it to the draft before you switch chats.

## Ask a side question

1. Select text in an agent's reply and choose **Side chat**.
2. Ask your question while the main chat keeps running. On desktop it opens in the side panel; on a paired phone it opens as a dialog.
3. Choose **Quote in main** on any side answer to place it in the main draft before sending.

> The side chat shares the main chat's workspace and permission mode, so file edits affect the same folder.

## Fork a chat

1. Open **More message actions** under a completed prompt or reply and choose **Fork from here**.
2. Review the starting commit or folder summary, then choose **Create fork**.
3. Continue in the new chat and workspace without interrupting the original conversation or changing its files.

## Check a photo before sending

Select the photo thumbnail in your draft. Use **Zoom in** to read small text in a screenshot and **Zoom out** to see the whole image. Choose **Back to draft** to keep editing the message.

## Open a web link beside the chat

1. On your Mac, click a web link in a private chat. The page opens in a tab next to Diff and Terminal.
2. Click the address to select it. Copy it, or type another one and press Enter.
3. Hold Command and click a link to use your default browser. Right-click it to choose each time or to copy it.

> Pages in the panel keep their own sign-ins, apart from your default browser. Use **Open externally** for a site that needs your camera, microphone or location, or for a sign-in that opens a second window.

## Choose a response speed

In a private chat, look below the effort setting for **Speed**. New chats start at Standard. If the control is missing, check [how speed depends on the model and account](/docs/providers/).

## Redirect a running task

1. Use Steer to send a correction now. Queue saves a follow-up for later. On Android, Enter adds a line.
2. For a fresh chat in the same checkout, send `/handoff` alone in an idle, independent private project chat with an existing conversation. Finish pending approvals and queued work first.

> The next chat gets a numbered title. The original is archived only after the receiving chat starts work and the original remains unchanged.

## Rewind carefully

1. When the chat is idle (or after a failed Codex or Claude Code turn), hover over your message and choose Rewind to here if a restore point exists. Review the confirmation before continuing.
2. For Codex app-server, and for interrupted, failed, or recovered Claude Code turns without a file checkpoint, only the conversation rewinds. Use Undo rewind before sending the next message to reverse it.

> When Claude Code recorded a file checkpoint for a turn, rewinding restores those files and can overwrite manual edits. Gomsoon cannot undo that file restore.

See [Steer and Queue](/docs/follow-ups/), [handoffs](/docs/handoff/) and [rewind behavior](/docs/rewind/) for the cases where the choice changes what happens to work in progress.
