---
title: "Import CLI conversations"
intro: "Continue an existing Claude Code, Codex or Antigravity session instead of pasting its transcript into a new chat."
order: 12
---

## Bring in active sessions

1. On the Mac that holds your sessions, open **Settings → Import CLI sessions**.
2. Use **Import active CLI sessions**. Gomsoon looks at the local session folders for the supported providers.
3. Find the conversation under its project. Check the folder and model before sending a follow-up. An imported conversation can keep a model different from your current default.

![Project folders and sessions found during import](../assets/screens/d-import.webp)

## A conversation is missing

Check whether the session is archived in the original tool. The importer looks for active sessions. For Antigravity, it scans the default login only. Adding a second account for fallback does not extend the scan.

If you archived the chat in Gomsoon, open **Archived** and restore it. Deleting an imported chat is different. Its original source remains on disk, but Gomsoon keeps it hidden on later imports. See [Archive and delete](/docs/archives/).
