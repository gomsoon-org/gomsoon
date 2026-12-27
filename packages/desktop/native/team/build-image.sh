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

# A provider's own CLI, unmodified, from its publisher's release.
if [ "${3:-}" = codex ]; then
  curl -q --location --proto '=https' --proto-redir '=https' --fail --silent --show-error --max-time 900 \
    --max-filesize 134217728 --output cli "$(value cli.codex.url)"
  test "$(digest cli)" = "$(value cli.codex.sha256)"
  chmod 400 cli
  exit 0
fi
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

# Docker Hub serves a layer by its digest. The token is anonymous and only for
# pulling this public repository.
curl -q --proto '=https' --fail --silent --show-error --max-time 60 --max-filesize 65536 \
  --output "$work/token.json" \
  'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull'
printf 'Authorization: Bearer %s\n' "$(plutil -extract token raw "$work/token.json")" > "$work/authorization"
curl -q --location --proto '=https' --proto-redir '=https' --fail --silent --show-error --max-time 600 \
  --max-filesize 134217728 --header "@$work/authorization" --output toolchain "$(value toolchain.url)"
test "$(digest toolchain)" = "$(value toolchain.sha256)"

for file in kernel initramfs; do
  hash=$(digest "$file")
  test "$hash" = "$(value "$file")"
  printf '%s  %s\n' "$hash" "$file"
done > SHA256SUMS
printf '%s  toolchain\n' "$(digest toolchain)" >> SHA256SUMS
chmod 400 kernel initramfs toolchain SHA256SUMS
