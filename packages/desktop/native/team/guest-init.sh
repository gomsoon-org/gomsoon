# Sourced by PID 1 once the private mounts exist. Unpacks the toolchain and
# hands the control port to the guest agent.
umask 022
for archive in /toolchain/*.tar.gz; do
  # Only the programs and libraries. The layer's account files stay out.
  tar -xzf "$archive" -C / usr
  rm "$archive"
done
ifconfig lo 127.0.0.1 netmask 255.0.0.0 up
chmod 600 /dev/hvc0
exec </dev/hvc0 >/dev/hvc0 2>/dev/null
stty raw -echo
# PID 1 stays a shell, so that it reaps whatever a stopped command leaves.
/usr/local/bin/node /guest-agent.cjs || true
poweroff -f
