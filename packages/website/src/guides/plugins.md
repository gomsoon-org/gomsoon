---
title: "Install a plugin"
intro: "Extend Gomsoon with agent tools, screens and commands from a local folder or GitHub repository."
order: 90
---

## Check the source first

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
