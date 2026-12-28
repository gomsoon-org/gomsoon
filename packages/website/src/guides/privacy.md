---
title: "Where your data goes"
intro: "Check what stays on the Mac and what you share with providers, paired phones, teammates and plugins."
order: 120
---

## Private work

The local daemon manages conversations, checkouts and terminals. Your CLI sends requests to its provider under its own settings. A local app does not make provider requests offline. When you switch AI in a conversation, the destination can receive earlier messages and excerpts of tool results.

## Paired phones

The Mac and Android device encrypt chat traffic end to end. The relay forwards encrypted frames. Notifications use a separate encrypted path through the hosted relay and Firebase Cloud Messaging. Delivery metadata such as timing and approximate size is still visible to the services.

Review notification previews on locked devices. A command or part of a reply can be visible there. Unpair a device you no longer use.

## Shared projects

Sharing grants access to retained history and permitted files. Check past command output for private material before inviting anyone. Members do not sign in on the host. The owner can allow them to run tasks that use the host’s AI plans. See [invitations and access](/docs/team-access/).

## Extensions

Plugins run with the host user’s access. Review the source and installation commands before installing one. A permission prompt inside an agent chat does not isolate a plugin from your files.

The marketplace counts new install requests automatically. Read [how install requests are counted](/docs/plugins/#how-install-requests-are-counted) for details about the temporary network fingerprint and daily totals.
