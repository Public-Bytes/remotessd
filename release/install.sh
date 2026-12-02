#!/bin/sh
# Installs remotessd-mount, the remoteSSD folder client for Linux.
#
#   curl -fsSL https://remotessd.com/install.sh | sh
#
# Settings (environment):
#   REMOTESSD_RELEASES     release host (default https://app.remotessd.com/releases)
#   REMOTESSD_VERSION      version to install (default: the newest)
#   REMOTESSD_INSTALL_DIR  where to put the binary (default /usr/local/bin as root, else ~/.local/bin)
#
# mount/latest (when no version is named) and the release's SHA256SUMS must carry a valid signature by the release key below (checked with OpenSSL 3,
# or Node.js if OpenSSL can't), and the download must match it, before anything is installed.
set -eu

# Public half of the release signing key (ed25519, base64 SPKI); the same key is in release/release-key.pub.
RELEASE_KEY=MCowBQYDK2VwAyEANLaSxVqpRb8gvPq5hBovhhKP3bDvjjIAwh8NXlCJRTY=

main() {
  base=${REMOTESSD_RELEASES:-https://app.remotessd.com/releases}
  base=${base%/}
  # Plain http only to this computer (a local test host); everything else must be https.
  case $base in
    https://*) proto='=https' ;;
    http://127.0.0.1[:/]* | http://localhost[:/]* | http://127.0.0.1 | http://localhost) proto='=http' ;;
    *) fail "REMOTESSD_RELEASES must be an https:// URL" ;;
  esac

  [ "$(uname -s)" = Linux ] || fail "remotessd-mount runs on Linux; on a Mac, use the remoteSSD desktop app"
  case $(uname -m) in
    x86_64 | amd64) arch=amd64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "no remotessd-mount build for $(uname -m); builds exist for x86_64 and aarch64" ;;
  esac

  if command -v curl >/dev/null 2>&1; then
    get() { curl -fsSL --retry 2 --proto "$proto" --proto-redir "$proto" -o "$2" "$1"; }
  elif command -v wget >/dev/null 2>&1; then
    if [ "$proto" = '=https' ]; then
      get() { wget -q --https-only -O "$2" "$1"; }
    else
      get() { wget -q -O "$2" "$1"; }
    fi
  else
    fail "needs curl or wget"
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    sum() { sha256sum "$1" | cut -d' ' -f1; }
  elif command -v shasum >/dev/null 2>&1; then
    sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
  else
    fail "needs sha256sum or shasum"
  fi

  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT INT TERM

  version=${REMOTESSD_VERSION:-}
  if [ -z "$version" ]; then
    get "$base/mount/latest" "$tmp/latest" || fail "can't reach $base/mount/latest"
    get "$base/mount/latest.sig" "$tmp/latest.sig" || fail "download of mount/latest.sig failed"
    { printf 'remotessd-release mount/latest\n'; cat "$tmp/latest"; } > "$tmp/signed-latest"
    verify_sig "$tmp/signed-latest" "$tmp/latest.sig" || fail "mount/latest is not signed by the remoteSSD release key; not installed"
    version=$(tr -d ' \r\n' < "$tmp/latest")
  fi
  case $version in
    '' | *[!0-9A-Za-z.+-]*) fail "bad version \"$version\" from $base" ;;
  esac

  file=remotessd-mount-linux-$arch
  say "downloading remotessd-mount $version ($arch) from $base"
  get "$base/mount/$version/$file" "$tmp/$file" || fail "download of $base/mount/$version/$file failed"
  get "$base/mount/$version/SHA256SUMS" "$tmp/SHA256SUMS" || fail "download of SHA256SUMS failed"
  get "$base/mount/$version/SHA256SUMS.sig" "$tmp/SHA256SUMS.sig" || fail "download of SHA256SUMS.sig failed"
  { printf 'remotessd-release mount/%s/SHA256SUMS\n' "$version"; cat "$tmp/SHA256SUMS"; } > "$tmp/signed"
  verify_sig "$tmp/signed" "$tmp/SHA256SUMS.sig" || fail "SHA256SUMS for $version is not signed by the remoteSSD release key; not installed"
  want=$(awk -v f="$file" '$2 == f || $2 == "*" f { print $1 }' "$tmp/SHA256SUMS")
  [ -n "$want" ] || fail "SHA256SUMS has no entry for $file"
  got=$(sum "$tmp/$file")
  [ "$want" = "$got" ] || fail "checksum mismatch for $file (expected $want, got $got); not installed"

  dir=${REMOTESSD_INSTALL_DIR:-}
  if [ -z "$dir" ]; then
    if [ "$(id -u)" = 0 ]; then dir=/usr/local/bin; else dir=$HOME/.local/bin; fi
  fi
  mkdir -p "$dir" || fail "can't create $dir"
  chmod 755 "$tmp/$file"
  # Copy next to the target, then rename, so a running mount keeps its old binary and nobody sees half a file.
  cp "$tmp/$file" "$dir/.remotessd-mount.new" || fail "can't write to $dir (set REMOTESSD_INSTALL_DIR, or run as root)"
  mv -f "$dir/.remotessd-mount.new" "$dir/remotessd-mount"
  say "installed $dir/remotessd-mount ($("$dir/remotessd-mount" -version 2>/dev/null || echo "$version"))"

  case ":$PATH:" in
    *":$dir:"*) ;;
    *) say "note: $dir is not on your PATH; add it, e.g.: echo 'export PATH=\"$dir:\$PATH\"' >> ~/.profile" ;;
  esac

  check_fuse
  say ""
  app=${base%/releases}
  login="remotessd login"
  [ "$app" = https://app.remotessd.com ] || login="remotessd login --url $app"
  say "next: you need a drive key. Sign in to the web app and create one under Agent keys: $app/keys"
  say "then sign in with that key and mount your drive with the remotessd command-line tool (Node 20 or later):"
  say "  npm install -g remotessd && $login && remotessd mount"
}

# verify_sig <file> <base64 signature file>: checks an ed25519 signature by RELEASE_KEY.
verify_sig() {
  key=${REMOTESSD_RELEASE_KEY:-$RELEASE_KEY}
  if command -v openssl >/dev/null 2>&1 && openssl version 2>/dev/null | grep -q '^OpenSSL [3-9]'; then
    printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' "$key" > "$tmp/release-key.pem"
    openssl base64 -d -A -in "$2" -out "$tmp/sig.bin" 2>/dev/null || return 1
    openssl pkeyutl -verify -pubin -inkey "$tmp/release-key.pem" -rawin -in "$1" -sigfile "$tmp/sig.bin" >/dev/null 2>&1
  elif command -v node >/dev/null 2>&1; then
    node -e 'const c = require("crypto"), f = require("fs"), [, d, s, k] = process.argv;
      const ok = c.verify(null, f.readFileSync(d), { key: Buffer.from(k, "base64"), format: "der", type: "spki" },
        Buffer.from(f.readFileSync(s, "utf8").trim(), "base64"));
      process.exit(ok ? 0 : 1);' "$1" "$2" "$key"
  else
    fail "checking the release signature needs OpenSSL 3 (the openssl package) or Node.js; install one and run this again"
  fi
}

check_fuse() {
  if command -v fusermount3 >/dev/null 2>&1 && [ -e /dev/fuse ]; then
    return 0
  fi
  say ""
  if ! command -v fusermount3 >/dev/null 2>&1; then
    say "FUSE 3 is not installed. remotessd-mount needs it to show the drive as a folder. Install it with:"
    if command -v apt-get >/dev/null 2>&1; then say "  sudo apt-get install fuse3"
    elif command -v dnf >/dev/null 2>&1; then say "  sudo dnf install fuse3"
    elif command -v yum >/dev/null 2>&1; then say "  sudo yum install fuse3"
    elif command -v pacman >/dev/null 2>&1; then say "  sudo pacman -S fuse3"
    elif command -v zypper >/dev/null 2>&1; then say "  sudo zypper install fuse3"
    elif command -v apk >/dev/null 2>&1; then say "  sudo apk add fuse3"
    else say "  your distribution's fuse3 package (it provides fusermount3)"
    fi
  fi
  if [ ! -e /dev/fuse ]; then
    say "/dev/fuse is missing. Load the module with 'sudo modprobe fuse'. In a container, the host must pass /dev/fuse through (for LXC: features: fuse=1)."
  fi
}

say() { printf '%s\n' "$*"; }
fail() { printf 'remotessd install: %s\n' "$*" >&2; exit 1; }

main "$@"
