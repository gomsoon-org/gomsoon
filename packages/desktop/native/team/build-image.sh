#!/bin/sh
# Run with a native helper architecture and a fresh, private output directory.
# Only macOS system tools are needed. The adjacent .sha256 at Alpine is the
# source for each ISO pin. Never fetch a replacement digest at runtime.
set -eu
umask 077
export PATH=/usr/bin:/bin
arch=$1
case "$arch" in arm64|x64) ;; *) exit 1 ;; esac
manifest="$(cd "$(dirname "$0")" && pwd)/image-manifest.json"
value() { plutil -extract "$arch.$1" raw "$manifest"; }
digest() { openssl dgst -sha256 "$1" | awk '{print $NF}'; }

cd "$2"
work=$(mktemp -d ./source.XXXXXXXX)
trap 'rm -rf "$work"' EXIT
curl -q --proto '=https' --fail --silent --show-error --max-time 180 \
  --max-filesize 134217728 --output "$work/image.iso" "$(value url)"
test "$(digest "$work/image.iso")" = "$(value sha256)"

tar -xOf "$work/image.iso" boot/vmlinuz-virt > "$work/kernel"
tar -xOf "$work/image.iso" boot/initramfs-virt > initramfs
if [ "$arch" = arm64 ]; then
  # The pinned arm64 EFI zboot header gives the gzip offset and length
  # as little-endian uint32s. VZLinuxBootLoader needs the uncompressed Image.
  set -- $(od -An -j 8 -N 8 -tu4 "$work/kernel")
  tail -c "+$((1 + $1))" "$work/kernel" > "$work/payload"
  head -c "$2" "$work/payload" | gzip -dc > kernel
else
  mv "$work/kernel" kernel
fi

for file in kernel initramfs; do
  hash=$(digest "$file")
  test "$hash" = "$(value "$file")"
  printf '%s  %s\n' "$hash" "$file"
done > SHA256SUMS
chmod 400 kernel initramfs SHA256SUMS
