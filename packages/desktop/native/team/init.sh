#!/bin/sh
# PID 1. The VM has no network interfaces except loopback and no shared disk.
set -eu
umask 077
export PATH=/usr/bin:/usr/sbin
/bin/busybox --install -s /usr/bin
mount -t devtmpfs devtmpfs /dev
mount -t proc proc /proc
mount -t sysfs sysfs /sys
chmod 755 /
mkdir -p /work /tmp
mount -t tmpfs -o size=512m,nodev,nosuid,mode=0700,uid=65534 tmpfs /work
chmod 1777 /tmp
cd /work
chmod 600 /dev/hvc0
exec </dev/hvc0 >/dev/hvc0 2>/dev/null
stty raw -echo
printf 'READY\n'

# One base64 frame per argv, with NUL separators. Command output and stdin
# cannot act as control frames. No command text is evaluated by PID 1.
while IFS= read -r frame; do
  printf '%s' "$frame" | base64 -d >/run/argv
  set --
  while IFS= read -r -d '' arg; do
    set -- "$@" "$arg"
  done </run/argv
  status=0
  su -s /bin/sh -c 'exec "$@"' -- nobody sh "$@" </dev/null >/dev/null 2>&1 || status=$?
  printf 'EXIT %s\n' "$status"
done
