#!/bin/sh
# Puts the remotessd-mount binaries the app ships with into bin/linux-<electron arch>/.
# usage: scripts/prepare-mount.sh [release folder from release/build.sh] (default ../dist/releases)
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
REL=${1:-$HERE/../dist/releases}
V=$(cat "$REL/mount/latest")
for pair in x64:amd64 arm64:arm64; do
  mkdir -p "$HERE/bin/linux-${pair%%:*}"
  cp "$REL/mount/$V/remotessd-mount-linux-${pair##*:}" "$HERE/bin/linux-${pair%%:*}/remotessd-mount"
  chmod 755 "$HERE/bin/linux-${pair%%:*}/remotessd-mount"
done
echo "remotessd-mount $V ready in $HERE/bin"
