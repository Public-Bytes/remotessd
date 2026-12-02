#!/usr/bin/env bash
# Builds release files for remotessd-mount (linux amd64 and arm64) into a folder laid out like the
# release host:
#   <out>/install.sh
#   <out>/mount/latest                       the newest version, e.g. "0.1.0"
#   <out>/mount/latest.sig                   with RELEASE_SIGNING_KEY set
#   <out>/mount/<version>/remotessd-mount-linux-<arch>
#   <out>/mount/<version>/SHA256SUMS
#   <out>/mount/<version>/SHA256SUMS.sig       with RELEASE_SIGNING_KEY set (see release/sign.mjs)
# usage: release/build.sh <version> [out]   (out defaults to ./dist/releases)
#
# The build is reproducible: pure Go (CGO off), -trimpath, no VCS stamp and an empty build id, so the
# same source and Go version give byte-identical binaries. Set GO to choose the Go toolchain.
set -euo pipefail
VERSION=${1:?usage: release/build.sh <version> [out]}
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]] || { echo "version must look like 1.2.3" >&2; exit 2; }
ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=$(mkdir -p "${2:-$ROOT/dist/releases}" && cd "${2:-$ROOT/dist/releases}" && pwd)
GO=${GO:-go}
DIR="$OUT/mount/$VERSION"
mkdir -p "$DIR"
for arch in amd64 arm64; do
  (cd "$ROOT/mount" && CGO_ENABLED=0 GOOS=linux GOARCH=$arch GOFLAGS=-mod=readonly \
    "$GO" build -trimpath -buildvcs=false -ldflags "-s -w -buildid= -X main.version=$VERSION" \
    -o "$DIR/remotessd-mount-linux-$arch" .)
done
(cd "$DIR" && sha256sum remotessd-mount-linux-* > SHA256SUMS)
printf '%s\n' "$VERSION" > "$OUT/mount/latest"
cp "$ROOT/release/install.sh" "$OUT/install.sh"
# Every client carries the same public key; a release signed for one must verify in all of them.
KEY=$(tr -d ' \n' < "$ROOT/release/release-key.pub")
for f in release/install.sh cli/remotessd.mjs desktop/src/update-check.js; do
  grep -qF "$KEY" "$ROOT/$f" || { echo "$f does not carry the key in release/release-key.pub" >&2; exit 1; }
done
if [ -n "${RELEASE_SIGNING_KEY:-}" ]; then
  node "$ROOT/release/sign.mjs" sign "$OUT"
else
  echo "RELEASE_SIGNING_KEY not set: SHA256SUMS and mount/latest are unsigned; sign the folder with release/sign.mjs before publishing" >&2
fi
cat "$DIR/SHA256SUMS"
echo "release files in $OUT"
