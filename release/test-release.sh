#!/usr/bin/env bash
# Checks release signing end to end on this machine, with a throwaway key: sign.mjs, publish.sh's
# refusals of unsigned folders, the signature and https checks in install.sh and in the CLI's download
# of remotessd-mount, and install.sh's npm step (with stand-in node and npm). Needs node, python3, openssl
# and curl; the CLI part also needs fusermount3 and /dev/fuse (it is skipped without them). Nothing leaves
# 127.0.0.1.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
SRV=
trap '[ -n "$SRV" ] && kill $SRV 2>/dev/null; rm -rf "$T"' EXIT
fails=0
ok() { if [ "$1" = 0 ]; then echo "PASS $2"; else echo "FAIL $2"; fails=$((fails + 1)); fi; }
not() { if "$@"; then return 1; else return 0; fi; }

PUB=$(node "$ROOT/release/sign.mjs" keygen "$T/test.key")
export RELEASE_PUBLIC_KEY=$PUB RELEASE_SIGNING_KEY=$T/test.key

# A release folder with stand-in binaries (shell scripts that answer -version and -status).
R=$T/rel
mk() {
  local v=$1 d=$R/mount/$1
  mkdir -p "$d"
  for a in amd64 arm64; do printf '#!/bin/sh\necho "remotessd-mount %s $*"\n' "$v" > "$d/remotessd-mount-linux-$a"; done
  (cd "$d" && sha256sum remotessd-mount-linux-* > SHA256SUMS)
}
mk 9.9.8; mk 9.9.9
echo 9.9.9 > "$R/mount/latest"
cp "$ROOT/release/install.sh" "$R/install.sh"
mkdir -p "$R/desktop/linux"
printf 'version: 9.9.9\nfiles:\n  - url: remoteSSD-9.9.9.AppImage\n    sha512: c2hhNTEy\n    size: 1\npath: remoteSSD-9.9.9.AppImage\nsha512: c2hhNTEy\n' > "$R/desktop/linux/latest-linux.yml"

(unset RELEASE_PUBLIC_KEY; node "$ROOT/release/sign.mjs" sign "$R" >/dev/null 2>&1); ok $(( $? == 0 )) "sign refuses a key that doesn't match release/release-key.pub"
node "$ROOT/release/sign.mjs" sign "$R" >/dev/null; ok $? "sign the release folder"
(RELEASE_SIGNING_KEY=$(grep -v -- ----- "$T/test.key" | tr -d '\n') node "$ROOT/release/sign.mjs" sign "$R" >/dev/null); ok $? "sign with the key given inline as its one-line PEM body"
(RELEASE_PRODUCTION=1 node "$ROOT/release/sign.mjs" sign "$R" >/dev/null 2>&1); ok $(( $? == 0 )) "a production signing refuses RELEASE_PUBLIC_KEY"
node "$ROOT/release/sign.mjs" verify "$R" >/dev/null; ok $? "verify the signed folder"
ok $([ -s "$R/mount/9.9.9/SHA256SUMS.sig" ] && [ -s "$R/mount/latest.sig" ] && [ -s "$R/desktop/linux/latest-linux.yml.sig" ]; echo $?) "SHA256SUMS, mount/latest and the feed have .sig files"

node -e 'const { verifyFeed } = require(process.argv[1]), f = require("fs"), d = process.argv[2];
  verifyFeed({ feed: f.readFileSync(d + "/latest-linux.yml"), sig: f.readFileSync(d + "/latest-linux.yml.sig"), rel: "desktop/linux/latest-linux.yml",
    info: { version: "9.9.9", files: [{ sha512: "c2hhNTEy" }] }, key: process.argv[3] });' "$ROOT/desktop/src/update-check.js" "$R/desktop/linux" "$PUB"
ok $? "the desktop app accepts the feed sign.mjs signed"
cp -r "$R" "$T/nolatestsig"; rm "$T/nolatestsig/mount/latest.sig"
WRANGLER=true bash "$ROOT/release/publish.sh" "$T/nolatestsig" bucket >/dev/null 2>&1; ok $(( $? == 0 )) "publish refuses a folder with an unsigned mount/latest"
cp -r "$R" "$T/unsigned"; rm "$T/unsigned/desktop/linux/latest-linux.yml.sig"
WRANGLER=true bash "$ROOT/release/publish.sh" "$T/unsigned" bucket >/dev/null 2>&1; ok $(( $? == 0 )) "publish refuses a folder with an unsigned feed"
WRANGLER=true bash "$ROOT/release/publish.sh" "$R" bucket "" >/dev/null 2>&1; ok $(( $? == 0 )) "publish refuses an empty prefix"
out=$(WRANGLER=true bash "$ROOT/release/publish.sh" "$R" bucket 2>&1); ok $? "publish accepts the signed folder"
ok $(echo "$out" | grep -A1 'latest-linux.yml.sig$' | tail -1 | grep -q 'latest-linux.yml$' && \
  [ "$(echo "$out" | grep -n 'latest-linux.yml.sig$' | cut -d: -f1)" -gt "$(echo "$out" | grep -n 'remotessd-mount-linux' | tail -1 | cut -d: -f1)" ]; echo $?) \
  "publish puts each feed's signature just before the feed, after the versioned files"

PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$T/serve" >/dev/null 2>&1 &
SRV=$!
serve() { rm -rf "$T/serve"; cp -r "$1" "$T/serve"; }
serve "$R"
for _ in $(seq 50); do curl -s "http://127.0.0.1:$PORT/" >/dev/null && break; sleep 0.1; done
BASE=http://127.0.0.1:$PORT

inst() { rm -rf "$T/bin"; env REMOTESSD_NO_CLI=1 "$@" REMOTESSD_RELEASES=$BASE REMOTESSD_INSTALL_DIR=$T/bin sh "$ROOT/release/install.sh" > "$T/inst.log" 2>&1; }
inst REMOTESSD_RELEASE_KEY=$PUB; ok $? "install.sh installs a signed release (openssl)"
ok $([ "$("$T/bin/remotessd-mount" -version)" = "remotessd-mount 9.9.9 -version" ]; echo $?) "installed binary is the release's"
mkdir -p "$T/fakessl"; printf '#!/bin/sh\necho "LibreSSL 3.3.6"\n' > "$T/fakessl/openssl"; chmod +x "$T/fakessl/openssl"
inst REMOTESSD_RELEASE_KEY=$PUB PATH="$T/fakessl:$PATH"; ok $? "install.sh falls back to node when openssl has no ed25519"
inst; ok $(( $? == 0 )) "install.sh refuses a release signed by another key (the built-in key)"
grep -q "not signed by the remoteSSD release key" "$T/inst.log"; ok $? "the refusal says why"
ok $([ ! -e "$T/bin/remotessd-mount" ]; echo $?) "nothing installed after a refusal"

cp -r "$R" "$T/evil"; d=$T/evil/mount/9.9.9
printf '#!/bin/sh\necho evil\n' > "$d/remotessd-mount-linux-amd64"; (cd "$d" && sha256sum remotessd-mount-linux-* > SHA256SUMS)
serve "$T/evil"
inst REMOTESSD_RELEASE_KEY=$PUB; ok $(( $? == 0 )) "install.sh refuses a replaced binary with a matching but unsigned SHA256SUMS"
cp -r "$R" "$T/old"; cp "$R/mount/9.9.8/"* "$T/old/mount/9.9.9/"
serve "$T/old"
inst REMOTESSD_RELEASE_KEY=$PUB; ok $(( $? == 0 )) "install.sh refuses an older release's signed sums served as a newer version"
# A host that points mount/latest at a version of its choosing: the old pointer's signature doesn't match.
cp -r "$R" "$T/steer"; echo 9.9.8 > "$T/steer/mount/latest"
serve "$T/steer"
inst REMOTESSD_RELEASE_KEY=$PUB; ok $(( $? == 0 )) "install.sh refuses a mount/latest changed after signing"
grep -q "mount/latest is not signed" "$T/inst.log"; ok $? "the refusal names mount/latest"
inst REMOTESSD_RELEASE_KEY=$PUB REMOTESSD_VERSION=9.9.8; ok $? "install.sh installs a named version without reading mount/latest"
cp -r "$R" "$T/nolatest"; rm "$T/nolatest/mount/latest.sig"
serve "$T/nolatest"
inst REMOTESSD_RELEASE_KEY=$PUB; ok $(( $? == 0 )) "install.sh refuses an unsigned mount/latest"
serve "$R"
env REMOTESSD_RELEASES=http://example.com REMOTESSD_INSTALL_DIR=$T/bin sh "$ROOT/release/install.sh" > "$T/inst.log" 2>&1
ok $(( $? == 0 )) "install.sh refuses a plain-http release host"
grep -q "must be an https:// URL" "$T/inst.log"; ok $? "the refusal names https"

# install.sh's npm step, with stand-ins: node prints FAKE_NODE_VERSION, npm records what it was asked to
# install and creates the command there. sysbin is the system's tools without node and npm.
chmod 755 "$T"
mkdir -p "$T/sysbin" "$T/fake"
for f in /usr/bin/* /bin/*; do
  n=${f##*/}; case $n in node | npm | npx | corepack) continue ;; esac
  [ -e "$T/sysbin/$n" ] || ln -s "$f" "$T/sysbin/$n"
done
printf '#!/bin/sh\necho "v$FAKE_NODE_VERSION"\n' > "$T/fake/node"
cat > "$T/fake/npm" <<'EOF2'
#!/bin/sh
case $1 in
  prefix) echo "$FAKE_NPM_PREFIX" ;;
  install) echo "$*" >> "$FAKE_NPM_LOG"; p=$FAKE_NPM_PREFIX; [ "$3" = --prefix ] && p=$4; mkdir -p "$p/bin" && : > "$p/bin/remotessd" ;;
  *) exit 1 ;;
esac
EOF2
chmod 755 "$T/fake/node" "$T/fake/npm"
cp "$ROOT/release/install.sh" "$T/install.sh"
cliinst() { rm -rf "$T/bin" "$T/npmg" "$T/npm.log"; env HOME=$T/home FAKE_NODE_VERSION=22.11.0 FAKE_NPM_PREFIX=$T/npmg FAKE_NPM_LOG=$T/npm.log \
  PATH="$T/fake:$T/sysbin" REMOTESSD_RELEASES=$BASE REMOTESSD_INSTALL_DIR=$T/bin REMOTESSD_RELEASE_KEY=$PUB "$@" sh "$T/install.sh" $CLIARGS > "$T/inst.log" 2>&1; }
CLIARGS=
cliinst; ok $? "install.sh with Node 22 installs the mount and the CLI"
[ -x "$T/bin/remotessd-mount" ] && grep -qx "install -g remotessd" "$T/npm.log" && grep -q "installed $T/npmg/bin/remotessd" "$T/inst.log"; ok $? "the CLI goes into npm's global folder when that is writable"
grep -q "remotessd login --url $BASE" "$T/inst.log" && grep -q "remotessd mount --enable" "$T/inst.log" && grep -q "$BASE/keys" "$T/inst.log" && \
  not grep -q "install the command-line tool" "$T/inst.log"; ok $? "next steps: key, login --url, mount, mount --enable"
cliinst PATH="$T/sysbin"; ok $? "install.sh without Node installs the mount"
[ -x "$T/bin/remotessd-mount" ] && [ ! -e "$T/npm.log" ] && grep -q "Node.js is not installed" "$T/inst.log" && grep -q "npm install -g remotessd" "$T/inst.log" && grep -q "nvm install 22" "$T/inst.log"; ok $? "without Node it says how to get Node with nvm and the CLI, and runs no npm"
cliinst FAKE_NODE_VERSION=18.19.0; ok $? "install.sh with Node 18 installs the mount"
[ ! -e "$T/npm.log" ] && grep -q "Node.js 18.19.0 is too old" "$T/inst.log" && grep -q "nvm install 22" "$T/inst.log"; ok $? "with Node 18 it says Node is too old, gives the nvm commands and runs no npm"
CLIARGS=--no-cli cliinst; ok $? "install.sh --no-cli"
[ -x "$T/bin/remotessd-mount" ] && [ ! -e "$T/npm.log" ] && grep -q -- "--no-cli" "$T/inst.log"; ok $? "--no-cli installs only the mount"
cliinst REMOTESSD_NO_CLI=1; [ $? = 0 ] && [ ! -e "$T/npm.log" ]; ok $? "REMOTESSD_NO_CLI=1 skips npm too"
CLIARGS=--bogus cliinst; ok $(( $? == 0 )) "install.sh refuses an unknown option"
# Not root and npm's global folder not writable: the CLI goes to ~/.local. As root, a stand-in id says
# uid 1000 and the global folder sits under a plain file, which nobody can create folders in.
mkdir -p "$T/ro" "$T/u/home" "$T/fakeid"; chmod 555 "$T/ro"; : > "$T/rofile"
upath="$T/fake:$T/sysbin"; uprefix=$T/ro/npm
if [ "$(id -u)" = 0 ]; then
  printf '#!/bin/sh\n[ "$1" = -u ] && { echo 1000; exit 0; }\nexec /usr/bin/id "$@"\n' > "$T/fakeid/id"; chmod 755 "$T/fakeid/id"
  upath="$T/fakeid:$upath"; uprefix=$T/rofile/npm
fi
env HOME=$T/u/home FAKE_NODE_VERSION=22.11.0 FAKE_NPM_PREFIX=$uprefix FAKE_NPM_LOG=$T/u/npm.log PATH="$upath" \
  REMOTESSD_RELEASES=$BASE REMOTESSD_INSTALL_DIR=$T/u/bin REMOTESSD_RELEASE_KEY=$PUB sh "$T/install.sh" > "$T/inst.log" 2>&1
ok $? "install.sh as a user who can't write npm's global folder"
grep -qx "install -g --prefix $T/u/home/.local remotessd" "$T/u/npm.log" && [ -e "$T/u/home/.local/bin/remotessd" ] && \
  grep -q "installed $T/u/home/.local/bin/remotessd" "$T/inst.log" && grep -q "$T/u/home/.local/bin is not on your PATH" "$T/inst.log"
ok $? "the CLI goes into ~/.local and it says how to add ~/.local/bin to PATH"

clienv() { env -u REMOTESSD_MOUNT_BIN HOME=$T/home XDG_CACHE_HOME=$T/home/.cache PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" \
  REMOTESSD_KEY=rssd_test REMOTESSD_URL=https://example.com REMOTESSD_INSTALL_DIR=$T/bin "$@"; }
rm -rf "$T/bin"
clienv REMOTESSD_RELEASES=$BASE REMOTESSD_RELEASE_KEY=$PUB node "$ROOT/cli/remotessd.mjs" mount --status "$T/mnt" > "$T/cli.log" 2>&1
[ $? -eq 3 ] && grep -q "not mounted" "$T/cli.log" && [ ! -e "$T/bin/remotessd-mount" ]; ok $? "CLI mount --status says not mounted and downloads nothing"

if command -v fusermount3 >/dev/null && [ -e /dev/fuse ]; then
  # The fake remotessd-mount prints its arguments and exits, so a foreground mount ends at once.
  cli() { rm -rf "$T/bin"; clienv "$@" node "$ROOT/cli/remotessd.mjs" mount --foreground "$T/mnt" > "$T/cli.log" 2>&1; }
  cli REMOTESSD_RELEASES=$BASE REMOTESSD_RELEASE_KEY=$PUB; grep -q "remotessd-mount 9.9.9 -drive" "$T/cli.log"; ok $? "CLI installs a signed release and runs it"
  ln -s . "$T/serve/releases"
  cli REMOTESSD_URL=$BASE REMOTESSD_RELEASE_KEY=$PUB; grep -q "from $BASE/releases" "$T/cli.log" && grep -q "remotessd-mount 9.9.9 -drive" "$T/cli.log"; ok $? "CLI downloads from the logged-in URL's /releases by default"
  rm "$T/serve/releases"
  cli REMOTESSD_RELEASES=$BASE; ok $(( $? == 0 )) "CLI refuses a release signed by another key"
  grep -q "not signed by the remoteSSD release key" "$T/cli.log" && [ ! -e "$T/bin/remotessd-mount" ]; ok $? "CLI says why and installs nothing"
  serve "$T/evil"
  cli REMOTESSD_RELEASES=$BASE REMOTESSD_RELEASE_KEY=$PUB; ok $(( $? == 0 )) "CLI refuses a replaced binary with an unsigned SHA256SUMS"
  serve "$T/steer"
  cli REMOTESSD_RELEASES=$BASE REMOTESSD_RELEASE_KEY=$PUB; ok $(( $? == 0 )) "CLI refuses a mount/latest changed after signing"
  grep -q "mount/latest is not signed" "$T/cli.log" && [ ! -e "$T/bin/remotessd-mount" ]; ok $? "CLI says why and installs nothing"
  serve "$R"
  cli REMOTESSD_RELEASES=http://example.com REMOTESSD_RELEASE_KEY=$PUB; ok $(( $? == 0 )) "CLI refuses a plain-http release host"
  ls "$T/bin" 2>/dev/null | grep -q '\.new$'; ok $(( $? == 0 )) "CLI leaves no temporary file"
else
  echo "SKIP CLI checks (no FUSE here)"
fi

echo "$fails failed"
[ "$fails" = 0 ]
