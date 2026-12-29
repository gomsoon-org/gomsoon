---
title: "Fix a connection problem"
intro: "Identify whether a failure involves the local daemon, a paired phone or the direct connection between two Macs."
order: 131
---

## The CLI cannot reach Gomsoon

Open the desktop app on the same Mac and try `~/.gomsoon/bin/gomsoon chat list` for a default installation. If the full path works but the short command fails, check [your shell path](/docs/cli/). If the command runs but reports no connection, check the daemon and any custom home or port.

## Android shows an old chat

Open the chat on the Mac and verify that the host is awake and connected. If you changed the phone relay, pair again using a new code. If chats update but alerts do not arrive, check [notification settings](/docs/notifications/) before changing the connection.

## The other Mac cannot join

Gomsoon provides connection setup. If you use a custom signaling server, check that both Macs use the same endpoint. A link expires after 24 hours and works only once. Request a new link if necessary. Verify the joining device and code before approval.

If the invitation works but tasks pause, check the direct network path between the Macs. The setup service does not relay project data. A working Android connection does not prove the two Macs can connect directly.
