# Sourced by PID 1 once the private mounts exist. Unpacks the toolchain and
# hands the control port to the guest agent.
umask 022
for archive in /toolchain/*.tar.gz; do
  # Only the programs and libraries. The layer's account files stay out.
  tar -xzf "$archive" -C / usr
  rm "$archive"
done
# A provider image also carries that provider's one program.
if [ -f /toolchain/cli/codex.tar.gz ]; then
  # The boot RAM disk holds at most half the memory, too little for it, so it
  # has a RAM disk of its own, read-only once unpacked.
  mkdir -p /opt/codex
  mount -t tmpfs -o size=384m,nodev,nosuid,mode=0755 tmpfs /opt/codex
  tar -xzf /toolchain/cli/codex.tar.gz -C /opt/codex
  rm /toolchain/cli/codex.tar.gz
  mv /opt/codex/codex-app-server-* /opt/codex/codex-app-server
  chown 0:0 /opt/codex/codex-app-server
  mount -o remount,ro /opt/codex
fi
ifconfig lo 127.0.0.1 netmask 255.0.0.0 up
chmod 600 /dev/hvc0 /dev/hvc1
# The second port carries only stops. It stays open from here on, since closing
# it would reset its settings.
exec 3</dev/hvc1
stty raw -echo <&3
exec </dev/hvc0 >/dev/hvc0 2>/dev/null
stty raw -echo
# PID 1 stays a shell, so that the guest powers off when the agent ends.
/usr/local/bin/node /guest-agent.cjs || true
poweroff -f
