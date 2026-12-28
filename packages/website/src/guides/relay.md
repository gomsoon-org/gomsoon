---
title: "Use your own phone relay"
intro: "Connect Android through your own relay and check which traffic still uses the hosted notification service."
order: 121
---

## Decide what to host

The default phone relay is `wss://relay.gomsoon.com/relay`. A custom relay forwards encrypted device traffic. It does not replace the signaling server for [shared projects](/docs/shared-projects/).

Push notifications still travel through the hosted service. A private phone relay does not need Firebase credentials.

## Prepare the server

The deployment guide assumes a dedicated Ubuntu 24.04 server with at least 1 GB of memory, SSH administration access, ports 80 and 443 available and a domain pointing to the server. Read the [deployment instructions](https://github.com/gomsoon-org/gomsoon/tree/v0.1.62/packages/relay) before running the script. It installs Docker and starts services behind Caddy.

## Pair again

1. Confirm that the server’s `/healthz` endpoint reports the deployed version over HTTPS.
2. On the Mac, enter the relay address under **Settings → Remote access**. For example, use `wss://relay.example.com/relay` with your own hostname.
3. Scan a new QR code with each phone. An existing pairing remembers the address it used originally.

Clear the custom address and pair again to return to the hosted relay.
