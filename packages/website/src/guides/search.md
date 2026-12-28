---
title: "Search chats and settings"
intro: "Find a project, return to a message or jump to a setting without working through every preferences page."
order: 43
---

## Start with Command K

Try a project name to reveal it in the sidebar. This is useful while you have an unsent draft. To open a conversation directly, search for its title or a distinctive phrase from a message.

![Search results with recent conversations and available actions](../assets/screens/d-find.webp)

## Find a control

Try “account priority” or “follow-ups.” Choose the matching setting and check the current value before changing it. Search also lists actions, so check whether a result opens a page or runs a command.

## Narrow the search

If you already know the conversation, use the find control inside that chat. For an archived task, open **Archived** and search by project or title. For file changes, use the [diff view](/docs/terminal/) in the correct checkout.

## Filter your results

Use double Shift or Command K for global search. Choose **Messages** to search past exchanges. Try these queries separately, replacing the example project name with your own.

```text
project:store provider:codex "empty cart"
from:me after:2026-12-01 before:2027-01-01 checkout
is:archived checkout -draft
```

The first query matches the exact workspace name and a phrase. The second includes December 1 but excludes January 1. The third excludes matches containing “draft.” Use Command F to find text within the current conversation.
