#!/usr/bin/env bash
# Crash test: kill -9 the mount process while a writer is saving files, start it again, and check
# that every save that returned is there and whole, on this mount and (after the upload) on MOUNT_B.
#   usage: crash.sh <seconds before the kill> [run-name]
# Starts its own mount at MOUNT_C with cache CACHE_C; MOUNT_B must be mounted (see lib.sh).
. "$(dirname "$0")/lib.sh"
SECS=${1:?usage: crash.sh <seconds> [run-name]}; RUN=${2:-crash-$SECS-$$}
L=$WORK/$RUN; rm -rf "$L"; mkdir -p "$L"
mount_up "$MOUNT_C" "$CACHE_C" "$STATS_C" || exit 1
python3 "$TEST_DIR/crash-writer.py" "$MOUNT_C/$RUN" "$L" > "$L/writer.out" 2>&1 &
W=$!
sleep "$SECS"
mount_kill "$MOUNT_C" "$CACHE_C"; echo "killed the mount after $SECS s"
sleep 1; kill $W 2>/dev/null; wait $W 2>/dev/null
mount_up "$MOUNT_C" "$CACHE_C" "$STATS_C" || exit 1
grep "journal:" "$CACHE_C.log" | tail -1
echo "this mount, right after restart:"; python3 "$TEST_DIR/crash-verify.py" "$MOUNT_C/$RUN" "$L"; rc1=$?
t0=$(now); drain "$CACHE_C" | grep -E '"pending"|lastError' | tr -d '\n'; echo " drained in $(since "$t0") s"
sleep 2
echo "the other mount:"; python3 "$TEST_DIR/crash-verify.py" "$MOUNT_B/$RUN" "$L"; rc2=$?
mount_down "$MOUNT_C" "$CACHE_C"
[ $rc1 = 0 ] && [ $rc2 = 0 ] && echo "PASS crash $SECS s" || { echo "FAIL crash $SECS s"; exit 1; }
