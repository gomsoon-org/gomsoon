#!/usr/bin/env bash
# Puts the current commit on a relay server and checks that it is serving.
# Paired devices reconnect by themselves; nothing needs to be paired again.
#
#   packages/relay/deploy/deploy.sh root@<server> <relay domain>
#
# GOMSOON_RELAY_MONTHLY_GB (default 500) and GOMSOON_RELAY_DAILY_GB_PER_ADDRESS (default 5) set
# the relay's transfer limits, and GOMSOON_RELAY_SERVER_GB (default 900) the transfer at which the
# server stops serving. When one is unset, the server keeps the value it was last deployed with.
#
# GOMSOON_RELAY_FCM_CREDENTIALS names a Google service account key on this computer that lets the
# relay send push notifications. Later deploys keep the key that is on the server.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 <ssh target> <relay domain>" >&2
  exit 2
fi
target=$1
domain=$2
[[ $domain =~ ^[A-Za-z0-9.-]+$ ]] || { echo "invalid domain: $domain" >&2; exit 2; }

root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
version=$(git -C "$root" rev-parse --short=12 HEAD)
remote=/opt/gomsoon-relay

# setting <name> <default>: the value set here, or else the one the server already uses.
setting() {
  local value=${!1:-}
  if [[ -z $value ]]; then
    value=$(ssh "$target" "sed -n 's/^$1=//p' $remote/packages/relay/deploy/.env 2>/dev/null || true") || return 1
  fi
  value=${value:-$2}
  [[ $value =~ ^[1-9][0-9]*$ ]] || { echo "invalid $1: $value" >&2; return 2; }
  echo "$value"
}
monthly_gb=$(setting GOMSOON_RELAY_MONTHLY_GB 500)
daily_gb=$(setting GOMSOON_RELAY_DAILY_GB_PER_ADDRESS 5)
server_gb=$(setting GOMSOON_RELAY_SERVER_GB 900)
credentials=${GOMSOON_RELAY_FCM_CREDENTIALS:-}
if [[ -n $credentials && ! -r $credentials ]]; then
  echo "cannot read GOMSOON_RELAY_FCM_CREDENTIALS: $credentials" >&2
  exit 2
fi
trap 'echo "Deploy failed. To go back, check out the previous commit and deploy again." >&2' ERR

ssh "$target" 'bash -s' < "$root/packages/relay/deploy/server-setup.sh"
git -C "$root" archive HEAD package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json packages/relay |
  ssh "$target" "mkdir -p $remote && rm -rf $remote/packages/relay/src && tar -xf - -C $remote"
if [[ -n $credentials ]]; then
  # Only the user the relay runs as in its container may read the key.
  ssh "$target" "cd $remote/packages/relay/deploy && umask 077 && mkdir -p secrets &&
    chown 1000:1000 secrets && chmod 700 secrets &&
    cat > secrets/fcm.json.new && chown 1000:1000 secrets/fcm.json.new &&
    mv secrets/fcm.json.new secrets/fcm.json" < "$credentials"
fi
# The old containers keep serving while the new image builds.
ssh "$target" "cd $remote/packages/relay/deploy &&
  printf 'GOMSOON_RELAY_DOMAIN=%s\nGOMSOON_RELAY_VERSION=%s\nGOMSOON_RELAY_MONTHLY_GB=%s\nGOMSOON_RELAY_DAILY_GB_PER_ADDRESS=%s\nGOMSOON_RELAY_SERVER_GB=%s\n' '$domain' '$version' '$monthly_gb' '$daily_gb' '$server_gb' > .env &&
  docker compose pull caddy &&
  docker compose build --pull &&
  docker compose up -d --force-recreate --wait &&
  docker image prune -f >/dev/null"
# The guard is the only stop for traffic the relay cannot count, so a deploy fails when it cannot run.
guard=$(ssh "$target" "systemctl start gomsoon-relay-guard.service && cat /var/lib/gomsoon-relay-guard/tx") || {
  echo "The transfer guard failed. See: ssh $target journalctl -u gomsoon-relay-guard" >&2
  exit 1
}
if [[ $guard == *" 1" ]]; then
  echo "The server has sent its $server_gb GB for this month, so the proxy stays stopped until the next month." >&2
  exit 1
fi

for _ in $(seq 1 30); do
  body=$(curl -fsS --max-time 5 "https://$domain/healthz" 2>/dev/null || true)
  if [[ $body == *"\"version\":\"$version\""* ]]; then
    echo "Deployed $version to https://$domain (limits: $monthly_gb GB a month, $daily_gb GB a day per address, server $server_gb GB)"
    if [[ $body == *'"forwarding":false'* ]]; then
      echo "Warning: the relay is up but has reached a transfer limit and is not forwarding." >&2
    fi
    if [[ $body == *'"push":false'* ]]; then
      echo "Push notifications are off. Set GOMSOON_RELAY_FCM_CREDENTIALS to turn them on."
    fi
    exit 0
  fi
  sleep 4
done
echo "The relay did not answer with version $version. To go back, check out the previous commit and deploy again." >&2
exit 1
