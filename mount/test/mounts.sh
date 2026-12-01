#!/usr/bin/env bash
# Start or stop the two test mounts (MOUNT_A and MOUNT_B, see lib.sh).
#   usage: mounts.sh up [flags...] | down | fresh [flags...]   (fresh = down, wipe both caches, up)
. "$(dirname "$0")/lib.sh"
case "${1:-}" in
up) mount_up "$MOUNT_A" "$CACHE_A" "$STATS_A" "${@:2}" && mount_up "$MOUNT_B" "$CACHE_B" "$STATS_B" "${@:2}" && echo "up: $MOUNT_A $MOUNT_B" ;;
down) mount_down "$MOUNT_A" "$CACHE_A"; mount_down "$MOUNT_B" "$CACHE_B"; echo down ;;
fresh)
  mount_down "$MOUNT_A" "$CACHE_A"; mount_down "$MOUNT_B" "$CACHE_B"
  rm -rf "$CACHE_A" "$CACHE_B"
  mount_up "$MOUNT_A" "$CACHE_A" "$STATS_A" "${@:2}" && mount_up "$MOUNT_B" "$CACHE_B" "$STATS_B" "${@:2}" && echo "up: $MOUNT_A $MOUNT_B" ;;
*) echo "usage: $0 up|down|fresh [flags]" >&2; exit 2 ;;
esac
