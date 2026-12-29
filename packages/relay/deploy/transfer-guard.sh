#!/usr/bin/env bash
# Run every few minutes by the server. The relay counts only the frames it forwards; this counts
# every byte the server sends, and stops the proxy before the plan's allowance is used up. When it
# cannot count, it stops the proxy too, so that the outage shows on the uptime monitor.
set -uo pipefail

limit_gb=${GOMSOON_RELAY_SERVER_GB:-900}
state=${GOMSOON_RELAY_GUARD_STATE:-/var/lib/gomsoon-relay-guard/tx}
net=${GOMSOON_RELAY_SYS_NET:-/sys/class/net}
compose=(docker compose --project-directory "$(dirname "$0")")
number='^[0-9]+$'

fail() {
  echo "gomsoon relay guard: $1; stopping the proxy" >&2
  "${compose[@]}" stop caddy signaling
  exit 1
}

# The word after "dev" in the default route, IPv4 first. Its shape differs between providers.
interface() {
  { ip -o route show default; ip -6 -o route show default; } 2>/dev/null |
    awk '{ for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit } }'
}

[[ $limit_gb =~ $number ]] || fail "GOMSOON_RELAY_SERVER_GB is not a number: $limit_gb"
counter=${GOMSOON_RELAY_TX_COUNTER:-}
if [[ -z $counter ]]; then
  dev=$(interface)
  [[ -n $dev ]] || fail "no default route to count"
  counter=$net/$dev/statistics/tx_bytes
fi
now=$(cat "$counter" 2>/dev/null) || fail "cannot read $counter"
[[ $now =~ $number ]] || fail "$counter does not hold a number"

month=$(date -u +%Y-%m)
if [[ -e $state ]]; then
  read -r saved_month total last stopped <"$state"
  [[ ${saved_month:-} =~ ^[0-9]{4}-[0-9]{2}$ && ${total:-} =~ $number &&
    ${last:-} =~ $number && ${stopped:-} =~ ^[01]$ ]] ||
    fail "$state is damaged; delete it to start counting again from zero"
else
  saved_month=$month total=0 last=$now stopped=0
fi
# The counter starts again from zero after a reboot.
if ((now >= last)); then delta=$((now - last)); else delta=$now; fi
if [[ $saved_month == "$month" ]]; then total=$((total + delta)); else total=0; fi
sent_gb=$((total / 1000000000))

if ((total >= limit_gb * 1000000000)); then
  ((stopped)) || echo "Sent $sent_gb GB this month, limit $limit_gb GB: stopping the proxy until next month"
  "${compose[@]}" stop caddy signaling || fail "could not stop the proxy"
  stopped=1
elif ((stopped)); then
  echo "Sent $sent_gb GB this month, limit $limit_gb GB: starting the proxy again"
  "${compose[@]}" start caddy signaling || fail "could not start the proxy"
  stopped=0
fi

if ! { mkdir -p "$(dirname "$state")" &&
  printf '%s %s %s %s\n' "$month" "$total" "$now" "$stopped" >"$state.tmp" &&
  mv "$state.tmp" "$state"; }; then
  fail "cannot write $state"
fi
sync "$state" 2>/dev/null || true
