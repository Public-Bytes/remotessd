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
# The download is checked against the release's SHA256SUMS before it is installed.
set -eu

main() {
  base=${REMOTESSD_RELEASES:-https://app.remotessd.com/releases}
  base=${base%/}

  [ "$(uname -s)" = Linux ] || fail "remotessd-mount runs on Linux; on a Mac, use the remoteSSD desktop app"
  case $(uname -m) in
    x86_64 | amd64) arch=amd64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "no remotessd-mount build for $(uname -m); builds exist for x86_64 and aarch64" ;;
  esac

  if command -v curl >/dev/null 2>&1; then
    get() { curl -fsSL --retry 2 -o "$2" "$1"; }
  elif command -v wget >/dev/null 2>&1; then
    get() { wget -q -O "$2" "$1"; }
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
    version=$(tr -d ' \r\n' < "$tmp/latest")
  fi
  case $version in
    '' | *[!0-9A-Za-z.+-]*) fail "bad version \"$version\" from $base" ;;
  esac

  file=remotessd-mount-linux-$arch
  say "downloading remotessd-mount $version ($arch) from $base"
  get "$base/mount/$version/$file" "$tmp/$file" || fail "download of $base/mount/$version/$file failed"
  get "$base/mount/$version/SHA256SUMS" "$tmp/SHA256SUMS" || fail "download of SHA256SUMS failed"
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
  say "next: sign in and mount your drive with the remotessd command-line tool:"
  say "  npm install -g remotessd && remotessd login && remotessd mount"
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
