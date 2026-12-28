---
title: "Install a plugin"
intro: "Find agent tools, screens and commands in the plugin marketplace, or add your own from a local folder or GitHub."
order: 90
---

## Browse the marketplace

Open the [plugin marketplace](/plugins/) and search by name, author, category or description. **Popular** counts install requests in the last 7 days, the last 30 days or all time. A request can count even if installation fails.

Open a plugin to preview it. **View source** takes you to the exact version on GitHub. **Open in Gomsoon** opens the plugin in the app. You still need to review the target Mac and setup commands before confirming installation.

Plugins run with your access to files, programs and the network. Install only plugins you trust. Leave automatic updates off to review each new version yourself.

## How install requests are counted

The marketplace server counts new install requests automatically. There is no opt-out. Updates and direct installs from GitHub or a local folder do not count.

To avoid counting repeat requests for the same plugin within an hour, the server uses a temporary fingerprint made from your network address, the plugin ID and a random salt. People on the same network may count as one request. The server keeps daily totals for each plugin and no personal installation history.

## Add a local folder or GitHub repository

1. Review the code and setup commands. Plugins run with your access and can run setup commands during installation.
2. In Settings, open Plugins and choose a local folder or GitHub repository. Check the installed version before using it.
3. Review changes before updating. A GitHub plugin stays at the installed commit until you update it.

![An installed plugin with its own Issues screen](../assets/screens/d-plugin.webp)

## Try the plugin

Check that **Run plugins** is on and the plugin is enabled. Each device asks before first running a plugin’s interface for a particular Mac. The interface runs with the app’s access. Updates do not repeat the approval prompt.

If the extension adds a screen, look for its entry in the sidebar. If it adds a tool, check **Instructions & tools → Agent tools**, then start a new private chat and ask for a small example. A plugin that only reacts to events may have no screen at all.

When a plugin stops responding, check its [logs](/docs/cli-automation/). If you need to stop it temporarily, disable it. Removing it also deletes its stored documents.

## Write your own

Start with the [word counter](/docs/plugin-quickstart/) to see how a manifest and an agent tool fit together. Then use the [plugin API](/docs/plugin-api/) to add a screen or respond to a completed run.
