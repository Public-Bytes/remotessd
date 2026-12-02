# Shared settings and helpers for the mount test scripts. Source it; don't run it.
# Every setting comes from the environment (or from a file named by REMOTESSD_ENV that sets them):
#   DRIVE_URL, DRIVE_KEY   drive service and key (required)
#   DRIVE                  drive name (default: main)
#   MOUNT_A, MOUNT_B       two mounts of the same drive, as two computers would have
#   CACHE_A, CACHE_B       their -cache directories
#   STATS_A, STATS_B       their -stats addresses (default: empty, the control socket in the cache)
#   MOUNT_C, CACHE_C       a third mount point and cache that crash tests start and kill themselves
#   STATS_C                its -stats address (default: empty)
#   MOUNT_BIN              the remotessd-mount binary (default: ../remotessd-mount)
#   WORK                   local folder for logs and reference copies (default: /tmp/remotessd-test)
#   MOUNT_FLAGS            extra flags for mounts the scripts start
set -u
if [ -n "${REMOTESSD_ENV:-}" ]; then set -a; . "$REMOTESSD_ENV"; set +a; fi
TEST_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
: "${DRIVE_URL:?set DRIVE_URL}" "${DRIVE_KEY:?set DRIVE_KEY}"
export DRIVE_URL DRIVE_KEY
DRIVE=${DRIVE:-main}
WORK=${WORK:-/tmp/remotessd-test}
MOUNT_BIN=${MOUNT_BIN:-$TEST_DIR/../remotessd-mount}
MOUNT_A=${MOUNT_A:-$WORK/mnt-a}; CACHE_A=${CACHE_A:-$WORK/cache-a}; STATS_A=${STATS_A:-}
MOUNT_B=${MOUNT_B:-$WORK/mnt-b}; CACHE_B=${CACHE_B:-$WORK/cache-b}; STATS_B=${STATS_B:-}
MOUNT_C=${MOUNT_C:-$WORK/mnt-c}; CACHE_C=${CACHE_C:-$WORK/cache-c}; STATS_C=${STATS_C:-}
MOUNT_FLAGS=${MOUNT_FLAGS:-}
export DRIVE WORK MOUNT_BIN MOUNT_A MOUNT_B MOUNT_C CACHE_A CACHE_B CACHE_C STATS_A STATS_B STATS_C MOUNT_FLAGS
mkdir -p "$WORK"
# Account keys (rssd_...) go in Authorization; a dev deployment's shared KEY goes in x-key.
case "$DRIVE_KEY" in rssd_*) AUTH_HEADER="Authorization: Bearer $DRIVE_KEY" ;; *) AUTH_HEADER="x-key: $DRIVE_KEY" ;; esac

# mount_up <mountpoint> <cache> <stats> [flags...]: start a mount in the background and wait for it.
# An empty <stats> keeps the default control endpoint, the unix socket in the cache directory.
mount_up() {
  local m=$1 c=$2 s=$3; shift 3
  mkdir -p "$m" "$(dirname "$c")"
  # shellcheck disable=SC2086
  nohup "$MOUNT_BIN" -drive "$DRIVE" -mount "$m" -cache "$c" ${s:+-stats "$s"} $MOUNT_FLAGS "$@" >> "$c.log" 2>&1 < /dev/null &
  echo $! > "$c.pid"
  for _ in $(seq 1 100); do mountpoint -q "$m" && return 0; sleep 0.2; done
  echo "mount at $m did not come up; see $c.log" >&2; return 1
}
# mount_down <mountpoint> <cache>: unmount and wait for the process, which drains pending uploads first.
mount_down() {
  local m=$1 c=$2 pid
  mountpoint -q "$m" && { fusermount3 -u "$m" 2>/dev/null || fusermount -u "$m" 2>/dev/null || umount -l "$m"; }
  pid=$(cat "$c.pid" 2>/dev/null) || return 0
  for _ in $(seq 1 1200); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.5; done
  echo "mount process $pid still running" >&2; return 1
}
# mount_kill <mountpoint> <cache>: kill -9 the mount process, as a crash would, and detach the mount point.
mount_kill() {
  local m=$1 c=$2
  kill -9 "$(cat "$c.pid")" 2>/dev/null
  sleep 0.5
  fusermount3 -u -z "$m" 2>/dev/null || fusermount -u -z "$m" 2>/dev/null || umount -l "$m" 2>/dev/null
  return 0
}
# drive_get <path>: read a file straight from the drive API.
drive_get() { curl -s "$DRIVE_URL/d/$DRIVE/read?path=$1" -H "$AUTH_HEADER"; }
# stats <cache> [query]: the counters of the mount using <cache>, from its control socket.
stats() { curl -s --unix-socket "$1/control.sock" "http://localhost/stats${2:-}"; }
# drain <cache> [timeout]: wait until the mount using <cache> has uploaded everything.
drain() { "$MOUNT_BIN" -sync -cache "$1" -drain-timeout "${2:-600s}"; }
pending() { "$MOUNT_BIN" -status -cache "$1" | awk '$1=="pending"{print $2}'; }
loadavg() { cut -d' ' -f1-3 /proc/loadavg; }
now() { date +%s.%N; }
since() { python3 -c "import sys; print(round($(now) - $1, 1))"; }
