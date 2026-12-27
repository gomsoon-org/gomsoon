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
. /guest-init.sh
