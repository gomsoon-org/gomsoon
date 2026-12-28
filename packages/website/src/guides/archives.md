---
title: "Archive and delete"
intro: "Decide whether to hide a chat, remove a project from the sidebar or delete a checkout and its local files."
order: 22
---

## Save a chat for later

Choose **Archive** from the chat menu. A running task asks for confirmation before it stops. For a chat-only archive, **Undo** restores the chat for ten seconds. It does not restart work.

Open **Archived** above Settings, search by title or project, then choose **Restore**. After the last chat closes, Gomsoon can release a clean checkout it created and recreate it when you restore the chat.

## Remove a project

**Remove project…** previews the checkouts under the project. Confirming stops tasks, closes terminals and archives chats. The original project folder, branches and external checkouts stay on disk.

Sidebar removal releases only eligible clean checkouts. A checkout with ignored files stays on disk. Explicit [worktree removal](/docs/worktrees/) can delete those files.

## Delete one conversation

Deleting a chat stops the current task and permanently erases the conversation from Gomsoon. You cannot undo it.

Choose **Delete chat…** and review the folder choice. **Keep this folder** is the default. Only an eligible idle private folder created for that chat can move to Trash. Deleting an imported conversation keeps it out of future imports.

For a different sidebar grouping without deleting anything, see [Move and pin chats](/docs/sidebar/).
