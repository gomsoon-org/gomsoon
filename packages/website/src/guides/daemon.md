---
title: "Keep work running on Mac"
intro: "Decide what happens when you quit the desktop app, restart the host or leave a schedule running without a window."
order: 81
---

## Window, app and daemon

The desktop window shows your chats. A local process called the daemon manages agent processes, schedules and terminals. Closing a window and stopping that process have different effects.

For scheduled work, set Gomsoon to open at login and keep the Mac awake. In **Settings → Daemon config**, check **Keep daemon running after quit**. With that option on, quitting the app can leave the daemon running. Use **Quit and Stop Daemon** when you need to shut both down. Finish active tasks first.

## After a restart

Check **Resume chats on restart**. Turn it off if you prefer to choose which interrupted chats resume. Open **Chats to resume** in the sidebar to revisit that choice.

If a reply says it was interrupted, check the working tree and terminal output before resending. A command may already have changed a file even if you missed the final reply. See [diffs and terminals](/docs/terminal/).

## Check the local connection

Run `gomsoon chat list` using the [CLI setup instructions](/docs/cli/). An empty list means the daemon answered. A connection error means you should check the app and the selected home directory.
