---
title: "Permissions and models"
intro: "Choose who can approve changes, see when a model switch takes effect and check what the next chat inherits."
order: 51
---

## Check before sending

Open the AI picker below the composer to select a provider, model and effort where supported. Open the adjacent permission picker separately. On Android both panels open from the bottom.

A device remembers the last choice per provider, including Full access. Check it when moving from a personal experiment to a work repository. A prompt asking the agent to be careful does not change its permission mode.

## Understand the boundaries

Use **Plan** where available to ask for a proposed approach before edits. Codex **Default permissions** can allow workspace edits. In **Auto-review**, the Codex reviewer handles approval decisions. **Full access** removes the Codex sandbox and permission prompts, including for network access and edits outside the project.

Gomsoon’s [agent tools](/docs/mcp/) run in the daemon outside the Codex sandbox. Codex asks before changes through those tools unless it has Full access. Third-party MCP servers and custom command rules may have their own permissions.

## Change AI mid-chat

A running reply keeps its original settings. The next message goes to the new AI with conversation history and excerpts from tool results. Check that the destination provider may receive that context before switching.

## Translate a menu label to a CLI mode

Check the provider before using `--mode`. The same label and command value can have very different meanings.

- **Claude Code** starts in Auto (`review`) where supported. Manual is `ask`. Bypass permissions is `auto`.
- **Codex** starts in Default permissions (`edits`). Auto-review is `review`. Full access is `full`.
- **Antigravity** starts in Default (`ask`). Auto is `review`. Skip permissions is `auto`.
- **Gemini CLI** starts in Default (`ask`). Auto edit is `edits`. YOLO is `auto`.

> Never infer the command value from the word “Auto.” On Claude Code and Antigravity, passing `auto` bypasses prompts. Use `review` for the reviewer.
