---
title: "Plugin API"
intro: "Connect a plugin’s background code to a screen, store its data and react to agent or schedule events."
order: 92
---

## Pick the right entry point

Use `daemon.ts` for host operations. Register agent tools during startup with `tools.add`. Tools default to write access. Mark a tool as read-only only when it makes no changes. Start with the [word counter](/docs/plugin-quickstart/).

An optional `app.tsx` runs inside the app on Mac and paired devices. Use `screens.add` for a main screen or `settings.add` for controls inside the plugin’s settings page.

## Keep the display current

For a counter, register a `count` handler with `requests.handle` on the daemon. Read it with `app.useRequest` in the screen. After a reset, publish a `changed` event and include that name in the request’s `refreshOn` list. The screen can request a fresh value instead of keeping a second copy of the counter.

## Handle events and shutdown

Subscribe with `on` to `agent.turn.finished`, `agent.permission.requested`, `agent.permission.resolved` or `schedule.run.finished`. Use `storage` for named JSON documents. Removing the plugin deletes this storage.

Return a cleanup function from the entry point and await pending saves. Cleanup has two seconds on disable, reload or removal. An uncaught background error can stop the plugin until you reload it.

[SDK types and examples for this release](https://github.com/gomsoon-org/gomsoon/tree/v0.1.62/packages/plugin-sdk)
