---
title: "Agents and branches"
intro: "Run tasks on separate branches or ask one agent to send work to another and report back."
order: 50
---

## Separate two changes

1. Start two chats from the same Git project. Select New worktree in each before sending. Each gets a separate checkout.
2. Review the branch diff and use the terminal in the corresponding workspace. Check the archive preview before removing a checkout.

> Use `.worktreeinclude` to copy selected ignored files. Review setup and cleanup commands in `gomsoon.json` before you approve them.

![A review agent reports back to its parent chat](../assets/screens/d-agents.webp)

## Ask another agent to review

1. In a private chat, try “Ask a Codex agent to review this diff without editing files. Summarize the findings here.” Make sure Codex is signed in first.
2. Follow the child chat or wait for its report in the original chat. The initiating agent receives updates when the other agent finishes, fails or needs input.

> For a different AI in the same chat, change the AI below the composer. The next message uses that AI with conversation history and excerpts of tool results.
