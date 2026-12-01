#!/usr/bin/env bash
# Start or stop a remoteSSD mount in the background.
#   usage: mount.sh up [extra remotessd-mount flags] | down | wipe
# Configuration (environment, or a file named by REMOTESSD_ENV that sets them):
#   DRIVE_URL, DRIVE_KEY   drive service and key (required for "up")
#   DRIVE                  drive name (default: main)
#   MOUNTPOINT             where to mount (default: $HOME/remotessd)
#   CACHE_DIR              local cache (default: ${XDG_CACHE_HOME:-$HOME/.cache}/remotessd)
#   MOUNT_BIN              the remotessd-mount binary (default: remotessd-mount next to this script)
#   MOUNT_LOG              log file (default: $CACHE_DIR.log)
set -u
if [ -n "${REMOTESSD_ENV:-}" ]; then set -a; . "$REMOTESSD_ENV"; set +a; fi
HERE=$(cd "$(dirname "$0")" && pwd)
DRIVE=${DRIVE:-main}
MOUNTPOINT=${MOUNTPOINT:-$HOME/remotessd}
CACHE_DIR=${CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/remotessd}
MOUNT_BIN=${MOUNT_BIN:-$HERE/remotessd-mount}
MOUNT_LOG=${MOUNT_LOG:-$CACHE_DIR.log}
case "${1:-}" in
up)
  : "${DRIVE_URL:?set DRIVE_URL}" "${DRIVE_KEY:?set DRIVE_KEY}"
  mkdir -p "$MOUNTPOINT" "$(dirname "$MOUNT_LOG")"
  export DRIVE_URL DRIVE_KEY
  nohup "$MOUNT_BIN" -drive "$DRIVE" -mount "$MOUNTPOINT" -cache "$CACHE_DIR" "${@:2}" >> "$MOUNT_LOG" 2>&1 &
  echo $! > "$CACHE_DIR.pid"
  for _ in $(seq 1 50); do mountpoint -q "$MOUNTPOINT" && break; sleep 0.2; done
  mountpoint "$MOUNTPOINT" ;;
down)
  fusermount3 -u "$MOUNTPOINT" || umount -l "$MOUNTPOINT"
  # Wait for the process to exit: on unmount it first drains pending uploads (see -drain-timeout).
  pid=$(cat "$CACHE_DIR.pid" 2>/dev/null)
  if [ -n "$pid" ]; then for _ in $(seq 1 600); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done; fi
  echo stopped ;;
wipe)
  rm -rf "$CACHE_DIR" ;;
*)
  echo "usage: $0 up [flags]|down|wipe" >&2; exit 2 ;;
esac
