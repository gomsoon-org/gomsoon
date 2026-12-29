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

## Connect the default account

Open **Settings → Providers & Accounts** on the Mac. Pick the matching tab. Codex appears under **Codex / GPT**. If the default account is missing, use **Scan default CLI**. Check the account marked **Next to run** before sending a prompt.

Open a new chat and select the AI below the message box. Check the model and access setting there. Leave the model at its default if you want the CLI to choose. Gemini CLI has no effort picker.

In a personal chat, look below effort for **Speed**. The choices come from Claude Code or Codex and can vary by model and account. New chats start at Standard. A lightning bolt marks a faster speed. Switching to another AI or a model without that speed resets it to Standard. Switching back leaves it at Standard.

Fast and Ultrafast can use more of your allowance. Claude Code Fast uses separate usage credits.

![The model and effort controls on a phone](../assets/screens/m-control.webp)

## Bring existing conversations over

Use [Import CLI sessions](/docs/import/) for existing Claude Code, Codex or Antigravity work. If you have multiple logins, [set their priority](/docs/accounts/) separately.
