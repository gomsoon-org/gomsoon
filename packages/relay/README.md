# Gomsoon relay

The relay forwards end-to-end encrypted frames between a Gomsoon daemon and its paired devices. It
keeps no messages and cannot read them.

It also hands notifications for paired phones to Firebase Cloud Messaging, which wakes a phone while
the app is closed. The Mac encrypts them for the phone, so neither the relay nor Google can read them.
Google keeps the ones for a phone that is offline; the relay does not.

Gomsoon uses the hosted relay at `wss://relay.gomsoon.com/relay` unless you save another address. The
Mac connects to it only while a device is paired or a pairing QR code is open.

## Run your own

You need an Ubuntu 24.04 server with 1 GB of memory, root access over SSH, ports 80 and 443 open to
the internet, and a domain name with a DNS record pointing at the server.

```bash
packages/relay/deploy/deploy.sh root@<server> relay.example.com
```

The script installs Docker on the server, copies the current commit, starts the relay behind Caddy
(which gets the TLS certificate), and waits until `https://relay.example.com/healthz` reports the new
version. Run it again to update; paired devices reconnect by themselves.

Then enter `wss://relay.example.com/relay` under **Settings → Remote access** in Gomsoon on the Mac,
and scan a new QR code with each phone: a paired phone keeps the address it was paired with. Clear the
field to go back to the hosted relay.

Notifications always go through the hosted relay, because Google only accepts them from the project the
Gomsoon app was built with. Your own relay needs no push credentials.

## Push notifications

A relay sends notifications when it has the key of a Google service account that may use Firebase Cloud
Messaging:

```bash
GOMSOON_RELAY_FCM_CREDENTIALS=~/keys/push.json \
  packages/relay/deploy/deploy.sh root@<server> relay.example.com
```

The key is copied to `packages/relay/deploy/secrets/fcm.json` on the server, readable only by the relay.
Later deploys keep it. `/healthz` reports `"push":true` when it is in use.

## Limits

| Limit | Default |
| --- | --- |
| Routes per address | 16 |
| Connections per address, per IPv6 /48 | 64, 128 |
| New connections per address | 60 at once, then 1 per second |
| Notifications per address, per IPv6 /48 | 60, 120 at once, then 1, 2 per second |
| Notifications of one /48 handled at once | 8 |
| Routes, connections in total | 512, 512 (new Macs may take 384) |
| Clients per route | 8 |
| Frame size | 1 MiB |
| Transfer per socket | 2 MiB/s after 32 MiB |
| Transfer per route | 8 MiB/s after 64 MiB |
| Transfer per address | 12 MiB/s after 96 MiB |
| Messages per socket | 2,000 per second after 10,000 |
| Messages per route | 6,000 per second after 30,000 |
| Messages per address | 10,000 per second after 50,000 |
| Unsent and waiting data per socket, in total | 4 MiB, 128 MiB |
| Transfer per address per day | 5 GB, and at most a tenth of the relay's day |
| Transfer per day (all routes) | 5 days' even share of what is left of the month, keeping half an even share for each later day |
| Transfer per month (all routes) | 500 GB |
| Transfer the server itself sends per month | 900 GB |

A sender over its own rate limit is slowed, not disconnected, and other senders do not wait for it.
Senders on one route, or behind one address, share those limits. A sender whose waiting or unread data
passes the limit above is disconnected. Pings count as messages. IPv6 addresses count by /64, and by
/48 for the daily transfer.

An address that reaches its daily limit is refused until the next day (UTC), and so are phones
connecting to a Mac at that address. A restart of the relay clears the daily counts. Even if every day
uses all it may, each day of the month keeps at least half an even share (about 8 GB a day for 500
GB). The last quarter of the connections is kept for the phones and data sockets of Macs that are
already connected. Eight IPv4 addresses can still take the rest.


The monthly limit is what keeps the server inside its transfer allowance: when it is reached, the
relay stops forwarding until the next month (UTC). It counts what the relay sends, plus 5% and 100
bytes a frame for headers. Set it below the allowance of your plan, and halve it if the plan also counts
incoming traffic:

```bash
GOMSOON_RELAY_MONTHLY_GB=800 GOMSOON_RELAY_SERVER_GB=950 \
  packages/relay/deploy/deploy.sh root@<server> relay.example.com
```

Later deploys keep these values until you set them again.

The relay cannot count what it does not forward, such as TLS handshakes and refused connections. A
timer on the server therefore also adds up every byte sent, every five minutes, and stops the proxy
at `GOMSOON_RELAY_SERVER_GB` until the next month (UTC). Set it below the allowance of your plan,
and halve it too if the plan counts incoming traffic. It starts counting from zero on its first run.
If it cannot read the counter or its own state, it stops the proxy as well, so the uptime monitor
sees it. Each deploy runs it once and fails if it fails or if the proxy is stopped. To see what it did:

```bash
ssh root@<server> journalctl -u gomsoon-relay-guard --since today
```

If it says its state is damaged, delete `/var/lib/gomsoon-relay-guard/tx` on the server. It then counts
from zero.

To hear about problems, point an uptime monitor at `https://relay.example.com/healthz` and have it
check for `"forwarding":true`.

If the relay cannot read its count, it logs `usage_file_damaged` and treats the month as spent. To
start the count again, on the server:

```bash
cd /opt/gomsoon-relay/packages/relay/deploy
docker compose exec relay rm /var/lib/gomsoon-relay/usage.json
docker compose restart relay
```

## Logs

The relay logs a summary with counts every ten minutes. It logs no addresses, route IDs, tokens, or
content. Caddy logs errors with addresses cut to /24 (IPv4) or /48 (IPv6), without headers or URLs.

```bash
ssh root@<server> 'cd /opt/gomsoon-relay/packages/relay/deploy && docker compose logs --tail 100'
```

## Without Docker

```bash
pnpm --filter @gomsoon/relay build
GOMSOON_RELAY_PORT=8787 pnpm --filter @gomsoon/relay start
```

| Variable | Meaning |
| --- | --- |
| `GOMSOON_RELAY_HOST`, `GOMSOON_RELAY_PORT` | Listen address (`0.0.0.0:8787`) |
| `GOMSOON_RELAY_TRUST_PROXY` | `1` behind a reverse proxy that sets `X-Forwarded-For` |
| `GOMSOON_RELAY_STATE_DIR` | Directory that keeps the month's transfer count |
| `GOMSOON_RELAY_MONTHLY_GB` | Monthly transfer limit |
| `GOMSOON_RELAY_DAILY_GB_PER_ADDRESS` | Daily transfer limit for one address |
| `GOMSOON_RELAY_FCM_CREDENTIALS_FILE` | Google service account key for push notifications |

Daemons and clients require `wss://` for any host other than localhost.
