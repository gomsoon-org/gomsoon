---
title: "Connect a coding agent"
intro: "Use the CLI you already have on your Mac. Check its login and model list before you start a private chat."
order: 11
---

## Check the CLI first

In Terminal, run the command for the provider you want. You only need one to get started.

- **Claude Code** — `claude`
- **Codex** — `codex`
- **Antigravity** — `agy`
- **Gemini CLI** — `gemini`

Complete the provider’s sign-in flow there. If the command fails in Terminal, resolve that first. Downloading Gomsoon alone doesn’t install the CLIs.

## Add an agent from the catalog

On the Mac or a paired phone, open **Settings → Providers & Accounts → Catalog**. Check the Mac name above the search box. Search for the agent and choose **+ Add** only if you trust it. The Mac may download and run code immediately. **Added** means the agent is registered. It can still need installation or sign-in.

- For a standalone CLI, follow the installation link on the Mac. For a launcher, install Node.js with `npx` or uv with `uvx`, as shown in the catalog. Choose **Check again** if it appears.
- Gemini CLI and fx already have entries on a new host. Add Oh My Pi or Hoplite here. Run `omp` to configure Oh My Pi. Run `hoplite login` and link the repository to a Hoplite project. Hoplite works on a cloud copy and cannot see unpushed changes.
- For GitHub Copilot, Mistral Vibe, Muse Code, OpenCode or Pi, install and configure the CLI on the Mac. Use `copilot login` or `vibe --setup` for the first two. Gomsoon needs `vibe-acp` for Vibe, `muse serve` for Muse Code, `opencode acp` for OpenCode and `pi` for Pi. Pi and Oh My Pi are separate agents.

For an unlisted ACP command, use **Custom → Add agent** on the Mac. Enter one argument per line. For a trusted provider plugin, open **Settings → Plugins**. Keep commands and credentials on the Mac.

If the connection drops, reconnect to the same Mac and reopen the chat. Check the latest reply and any pending permission request before sending again. If a model or effort is rejected, refresh the model list and choose a setting offered for that model.

## Connect the default account for the first four CLIs

Open **Settings → Providers & Accounts** on the Mac. Pick the matching tab. Codex appears under **Codex / GPT**. If the default account is missing, use **Scan default CLI**. Check the account marked **Next to run** before sending a prompt.

Open a new chat and select the AI below the message box. Check the model and access setting there. Leave the model at its default if you want the CLI to choose. Effort appears only when the integration offers a choice for that model.

In a personal chat, look below effort for **Speed**. The choices come from Claude Code or Codex and can vary by model and account. New chats start at Standard. A lightning bolt marks a faster speed. Switching to another AI or a model without that speed resets it to Standard. Switching back leaves it at Standard.

Fast and Ultrafast can use more of your allowance. Claude Code Fast uses separate usage credits.

![The model and effort controls on a phone](../assets/screens/m-control.webp)

## Bring existing conversations over

Use [Import CLI sessions](/docs/import/) for existing Claude Code, Codex or Antigravity work. If you have multiple logins, [set their priority](/docs/accounts/) separately.
