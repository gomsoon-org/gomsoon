#!/usr/bin/env bash
# Prepares an Ubuntu 24.04 server for the relay. Run as root; safe to run again.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

if ! docker compose version >/dev/null 2>&1 || ! command -v ufw >/dev/null; then
  # This script arrives on standard input, which apt-get must not read.
  apt-get update </dev/null
  apt-get install -y docker.io docker-buildx docker-compose-v2 ufw unattended-upgrades curl </dev/null
fi
systemctl enable --now docker

ufw allow OpenSSH >/dev/null
# SSH may listen elsewhere than port 22; keep the port this session came in on open.
if [[ -n ${SSH_CONNECTION:-} ]]; then ufw allow "${SSH_CONNECTION##* }/tcp" >/dev/null; fi
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
# The firewall's log would hold full client addresses.
ufw allow proto udp from 0.0.0.0/0 to any port 3478 >/dev/null
ufw logging off >/dev/null
ufw --force enable >/dev/null

guard=/opt/gomsoon-relay/packages/relay/deploy
cat >/etc/systemd/system/gomsoon-relay-guard.service <<EOF
[Unit]
Description=Stop the Gomsoon relay before the server's transfer allowance is used up
ConditionPathExists=$guard/transfer-guard.sh

[Service]
Type=oneshot
EnvironmentFile=-$guard/.env
ExecStart=/usr/bin/env bash $guard/transfer-guard.sh
EOF
cat >/etc/systemd/system/gomsoon-relay-guard.timer <<'EOF'
[Unit]
Description=Check the Gomsoon relay server's transfer

[Timer]
OnCalendar=*:0/5

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now gomsoon-relay-guard.timer
