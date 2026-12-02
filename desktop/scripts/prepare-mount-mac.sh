#!/bin/sh
# Builds remotessd-mount for macOS (arm64 and x86_64, joined with lipo) into bin/darwin-universal/.
# Run on a Mac with Go installed. usage: scripts/prepare-mount-mac.sh [mount version]
# The version is the mount's (release/build.sh), not the app's; it defaults to $RELEASE_VERSION.
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
V=${1:-${RELEASE_VERSION:?pass the mount version or set RELEASE_VERSION}}
OUT=$HERE/bin/darwin-universal
mkdir -p "$OUT"
cd "$HERE/../mount"
for a in arm64 amd64; do
  CGO_ENABLED=0 GOOS=darwin GOARCH=$a go build -trimpath -buildvcs=false -ldflags "-s -w -buildid= -X main.version=$V" -o "$OUT/remotessd-mount-$a" .
done
lipo -create -output "$OUT/remotessd-mount" "$OUT/remotessd-mount-arm64" "$OUT/remotessd-mount-amd64"
rm "$OUT/remotessd-mount-arm64" "$OUT/remotessd-mount-amd64"
chmod 755 "$OUT/remotessd-mount"
echo "remotessd-mount $V ready in $OUT"
