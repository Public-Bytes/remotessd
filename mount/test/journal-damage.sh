#!/usr/bin/env bash
# Power-loss simulation: save 41 files, kill -9 the mount while they are still in the journal, damage
# the end of the journal log, start the mount again and check what it replays and uploads.
#   truncate: cut the last 300 bytes (a torn last record)
#   corrupt:  flip one byte 500 bytes from the end (a damaged record)
# The damaged record may lose that one save (the last file then is missing, or empty as it was
# created); every other file must come back whole, and no file with wrong content.
#   usage: journal-damage.sh truncate|corrupt
# Starts its own mount at MOUNT_C with a fresh cache; MOUNT_B must be mounted (see lib.sh).
. "$(dirname "$0")/lib.sh"
MODE=${1:?usage: journal-damage.sh truncate|corrupt}
C=$CACHE_C-power; L=$WORK/power-$MODE-$$; rm -rf "$L" "$C"; mkdir -p "$L"
mount_up "$MOUNT_C" "$C" "$STATS_C" || exit 1
D=$MOUNT_C/power-$MODE-$$; mkdir -p "$D"; sleep 1
head -c 300000 /dev/urandom > "$L/big"; cat "$L/big" > "$D/big"
for i in $(seq 1 40); do head -c 1000 /dev/urandom > "$L/p$i"; cat "$L/p$i" > "$D/p$i"; done
mount_kill "$MOUNT_C" "$C"
log=$(ls "$C"/journal/log-* | tail -1); sz=$(stat -c %s "$log")
echo "killed; log $(basename "$log") has $sz bytes"
case $MODE in
truncate) truncate -s $((sz - 300)) "$log"; echo "cut the last 300 bytes" ;;
corrupt) printf '\xff' | dd of="$log" bs=1 seek=$((sz - 500)) conv=notrunc 2>/dev/null; echo "flipped one byte 500 bytes from the end" ;;
*) echo "unknown mode $MODE" >&2; exit 2 ;;
esac
mount_up "$MOUNT_C" "$C" "$STATS_C" || exit 1
grep "journal:" "$C.log" | tail -1
check() { # <dir> <label>
  local ok=0 lost=0 bad=0 f
  for f in big $(seq -f p%g 1 40); do
    if cmp -s "$L/$f" "$1/$f"; then ok=$((ok + 1))
    elif [ ! -s "$1/$f" ]; then lost=$((lost + 1)); echo "lost the save of $f ($([ -e "$1/$f" ] && echo empty || echo missing))"
    else bad=$((bad + 1)); echo "BAD $2 $f"; fi
  done
  echo "$2: ok=$ok lost=$lost bad=$bad of 41"
  [ $bad = 0 ] && [ $lost -le 1 ]
}
check "$D" "this mount after replay"; r1=$?
drain "$C" 300s | tr -d '\n' | cut -c1-200; echo
sleep 2
check "$MOUNT_B/power-$MODE-$$" "other mount after upload"; r2=$?
mount_down "$MOUNT_C" "$C"; rm -rf "$C"
[ $r1 = 0 ] && [ $r2 = 0 ] && echo "PASS journal damage ($MODE)" || { echo "FAIL journal damage ($MODE)"; exit 1; }
