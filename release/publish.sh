#!/usr/bin/env bash
# Uploads a release folder (from release/build.sh, plus desktop/dist files copied into desktop/linux/) to
# the R2 bucket that the drive Worker serves at /releases/ and /install.sh.
# usage: release/publish.sh <folder> <bucket> [prefix]    (prefix default "releases/")
# Versioned files are uploaded first and the "latest" pointers last, so clients never see a pointer to a
# version that isn't there yet. Needs wrangler logged in (npx wrangler login).
set -euo pipefail
SRC=$(cd "${1:?usage: release/publish.sh <folder> <bucket> [prefix]}" && pwd)
BUCKET=${2:?bucket name}
PREFIX=${3:-releases/}
WRANGLER=${WRANGLER:-npx wrangler}
put() { $WRANGLER r2 object put "$BUCKET/$PREFIX$1" --file "$SRC/$1" --remote >/dev/null && echo "uploaded $1"; }
cd "$SRC"
mapfile -t files < <(find . -type f ! -name '.*' | sed 's|^\./||' | sort)
for f in "${files[@]}"; do
  case $f in install.sh | */latest | */latest*.yml | */latest*.json) ;; *) put "$f" ;; esac
done
for f in "${files[@]}"; do
  case $f in install.sh | */latest | */latest*.yml | */latest*.json) put "$f" ;; esac
done
