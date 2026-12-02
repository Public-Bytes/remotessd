#!/usr/bin/env bash
# Uploads a release folder (from release/build.sh, plus desktop/dist files copied into desktop/linux/) to
# the R2 bucket that the drive Worker serves at /releases/ and /install.sh.
# usage: release/publish.sh <folder> <bucket> [prefix]    (prefix default "releases/")
# Versioned files are uploaded first and the "latest" pointers last, so clients never see a pointer to a
# version that isn't there yet. Needs wrangler logged in (npx wrangler login).
# Refuses a folder whose mount/latest, SHA256SUMS and update feeds aren't all signed (release/sign.mjs).
set -euo pipefail
SRC=$(cd "${1:?usage: release/publish.sh <folder> <bucket> [prefix]}" && pwd)
BUCKET=${2:?bucket name}
PREFIX=${3-releases/}
[[ -n $PREFIX && $PREFIX == */ ]] || { echo "prefix must be non-empty and end in /" >&2; exit 2; }
node "$(dirname "$0")/sign.mjs" verify "$SRC" >/dev/null || { echo "release folder is not fully signed; run release/sign.mjs sign first" >&2; exit 1; }
WRANGLER=${WRANGLER:-npx wrangler}
put() { $WRANGLER r2 object put "$BUCKET/$PREFIX$1" --file "$SRC/$1" --remote >/dev/null && echo "uploaded $1"; }
cd "$SRC"
# Hidden files and folders are never release files: wrangler writes its account cache to .wrangler/ in
# the working directory, which is this folder.
mapfile -t files < <(find . -type f ! -path '*/.*' | sed 's|^\./||' | sort)
for f in "${files[@]}"; do
  case $f in install.sh | */latest | */latest.sig | */latest*.yml | */latest*.yml.sig | */latest*.json) ;; *) put "$f" ;; esac
done
# A pointer's or feed's signature goes up just before it: a client that reads the new feed with the old
# signature (or the reverse) refuses that update check and tries again later.
for f in "${files[@]}"; do
  case $f in install.sh | */latest*.json) put "$f" ;; */latest | */latest*.yml) put "$f.sig"; put "$f" ;; esac
done
