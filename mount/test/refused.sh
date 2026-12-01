#!/usr/bin/env bash
# An upload the drive refuses (here: a read-only key) must keep the data on this computer, in
# <cache>/.remotessd-conflicts with a note of why, and the mount's status must say so.
#   RO_KEY     a read-only key for a drive (required)
#   RO_DRIVE   that drive's name (default: -, the key's own drive)
# Starts its own mount at MOUNT_C with cache CACHE_C-ro.
. "$(dirname "$0")/lib.sh"
: "${RO_KEY:?set RO_KEY to a read-only key}"
C=$CACHE_C-ro; rm -rf "$C"; mkdir -p "$MOUNT_C"
(DRIVE_KEY=$RO_KEY; DRIVE=${RO_DRIVE:--}; mount_up "$MOUNT_C" "$C" "$STATS_C") || exit 1
want="precious $(date +%s)"
echo "$want" > "$MOUNT_C/precious-$$.txt"; echo "close rc=$?"
echo "read back at once: $(cat "$MOUNT_C/precious-$$.txt")"
sleep 4
"$MOUNT_BIN" -status -cache "$C" | grep -E "refused|lastError|pending "
# The shell may close the file once before writing (an empty save), so take the latest kept copy.
f=$(ls "$C/.remotessd-conflicts/" | grep -v '\.json$' | grep "precious-$$" | sort | tail -1)
got=$(cat "$C/.remotessd-conflicts/$f" 2>/dev/null)
echo "kept: $f"; cat "$C/.remotessd-conflicts/$f.json" 2>/dev/null; echo
mount_down "$MOUNT_C" "$C"
[ "$got" = "$want" ] && echo "PASS refused upload kept" || { echo "FAIL refused upload kept"; exit 1; }
