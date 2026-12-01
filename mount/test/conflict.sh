#!/usr/bin/env bash
# Two writers on one file: A opens it, B saves it meanwhile, then A saves. The last save wins, A's
# mount counts a conflict, and B's version stays in the drive's history.
. "$(dirname "$0")/lib.sh"
A=$MOUNT_A/conflict-$$; B=$MOUNT_B/conflict-$$; mkdir -p "$A"
echo v1 > "$A/c.txt"; sync "$MOUNT_A"; sleep 2
conflicts() { "$MOUNT_BIN" -status -cache "$CACHE_A" | awk '$1=="conflicts"{print $2}'; }
c0=$(conflicts)
python3 - "$A/c.txt" "$B/c.txt" <<'PY'
import os, sys, time
a, b = sys.argv[1], sys.argv[2]
fa = open(a, "r+")                       # A starts from version 1
with open(b, "w") as fb:                 # B saves meanwhile
    fb.write("from B\n"); fb.flush(); os.fsync(fb.fileno())
sys.stdout.flush(); time.sleep(2)
fa.seek(0); fa.truncate(); fa.write("from A\n"); fa.close()   # A saves last
PY
sync "$MOUNT_A"; sync "$MOUNT_B"; sleep 2
c1=$(conflicts)
a=$(cat "$A/c.txt"); b=$(cat "$B/c.txt")
echo "A sees: $a | B sees: $b | conflicts counted on A: $((c1 - c0))"
[ "$a" = "from A" ] && [ "$b" = "from A" ] && [ $((c1 - c0)) -ge 1 ] && echo "PASS conflict" || { echo "FAIL conflict"; exit 1; }
