#!/usr/bin/env bash
# Two computers save the same file, each starting from the same version. Text edits that don't overlap
# are merged on the drive and both mounts end up with both edits; overlapping edits and binary files keep
# the last save, and the other save stays in the drive's history.
. "$(dirname "$0")/lib.sh"
D=merge-$$; A=$MOUNT_A/$D; B=$MOUNT_B/$D; mkdir -p "$A"
fails=0
check() { if [ "$1" = 0 ]; then echo "PASS $2"; else echo "FAIL $2"; fails=$((fails + 1)); fi; }
stat_of() { "$MOUNT_BIN" -status -cache "$1" | awk -v k="$2" '$1==k{print $2}'; }
versions() { curl -s "$DRIVE_URL/d/$DRIVE/versions?path=/$D/$1" -H "$AUTH_HEADER"; }
settle() { sync "$MOUNT_A"; sync "$MOUNT_B"; sleep 3; }

# edit <file> <A-edit> <B-edit> [binary]: A opens the file and reads it (an editor's buffer), B changes
# it and its save reaches the drive, then A writes its whole buffer back with its own edit. Edits are
# Python expressions on `s`, the content.
edit() {
  python3 - "$A/$1" "$B/$1" "$2" "$3" "$MOUNT_B" "${4:-}" <<'PY'
import os, sys
a, b, ea, eb, mb, binary = sys.argv[1:7]
mode = "rb+" if binary else "r+"
fa = open(a, mode, **({} if binary else {"newline": ""}))
s = fa.read()
mine = eval(ea)
with open(b, "rb" if binary else "r", **({} if binary else {"newline": ""})) as f: s = f.read()
with open(b, "wb" if binary else "w", **({} if binary else {"newline": ""})) as f:
    f.write(eval(eb)); f.flush(); os.fsync(f.fileno())
os.system(f"sync {mb}")
fa.seek(0); fa.truncate(); fa.write(mine); fa.close()
PY
}
lines() { python3 -c "import sys; print(''.join(f'line {i}{sys.argv[1]}' for i in range(1, 41)), end='')" "$1"; }

lines $'\n' > "$A/plan.md"; settle
m0=$(stat_of "$CACHE_A" merged); c0=$(stat_of "$CACHE_A" conflicts)
edit plan.md 's.replace("line 2\n", "line 2 from A\n")' 's.replace("line 39\n", "line 39 from B\n")'
settle
want=$(lines $'\n' | sed 's/^line 2$/line 2 from A/; s/^line 39$/line 39 from B/')
[ "$(cat "$A/plan.md")" = "$want" ]; check $? "top edit on A and bottom edit on B: A's mount shows both"
[ "$(cat "$B/plan.md")" = "$want" ]; check $? "B's mount shows both"
[ "$(drive_get "/$D/plan.md")" = "$want" ]; check $? "the drive holds both"
[ "$(stat_of "$CACHE_A" merged)" -gt "$m0" ]; check $? "A's mount status counts the merge"

# A saves again from its merged copy: no conflict, nothing lost.
python3 -c "import sys; p=sys.argv[1]; s=open(p).read(); open(p,'w').write(s.replace('line 20\n','line 20 again\n'))" "$A/plan.md"; settle
[ "$(cat "$B/plan.md")" = "$(echo "$want" | sed 's/^line 20$/line 20 again/')" ]; check $? "a later save from A keeps B's edit"

# Same line on both: the last save (A) wins, B's save is in history.
edit plan.md 's.replace("line 10\n", "line 10 by A\n")' 's.replace("line 10\n", "line 10 by B\n")'
settle
grep -q "^line 10 by A$" "$B/plan.md" && ! grep -q "by B" "$B/plan.md"; check $? "same line: the last save wins on both mounts"
versions plan.md | python3 -c "
import json, sys, urllib.request, os
v = json.load(sys.stdin)['versions']
print('history:', [(x['version'], x.get('how')) for x in v][:6])
" ; vid=$(versions plan.md | python3 -c "import json,sys; v=json.load(sys.stdin)['versions']; print(v[0]['vid'])")
curl -s "$DRIVE_URL/d/$DRIVE/read?path=/$D/plan.md&vid=$vid" -H "$AUTH_HEADER" | grep -q "^line 10 by B$"; check $? "B's losing save is in the drive's history"
[ "$(stat_of "$CACHE_A" conflicts)" -gt "$c0" ]; check $? "A's mount status counts the overlap as a conflict"

# CRLF file: merged, CRLF kept.
lines $'\r\n' > "$A/win.txt"; settle
edit win.txt 's.replace("line 1\r\n", "first\r\n")' 's.replace("line 40\r\n", "last\r\n")'
settle
python3 - "$B/win.txt" <<'PY'
import sys
s = open(sys.argv[1], "rb").read()
ok = s.startswith(b"first\r\n") and s.endswith(b"last\r\n") and s.count(b"\n") == s.count(b"\r\n") == 40
sys.exit(0 if ok else 1)
PY
check $? "CRLF file: both edits kept, CRLF endings throughout"

# Binary file: last save wins.
head -c 3000 /dev/urandom > "$A/blob.bin"; settle
edit blob.bin 'b"A" + s' 's + b"B"' binary
settle
head -c 1 "$B/blob.bin" | grep -q A && [ "$(tail -c 1 "$B/blob.bin")" != B ]; check $? "binary file: last save wins"

# An editor that rewrites the whole file (truncate and write everything) but changes one line.
lines $'\n' > "$A/edit.md"; settle
edit edit.md '"".join(l if l != "line 5\n" else "five\n" for l in s.splitlines(True))' 's.replace("line 30\n", "thirty\n")'
settle
grep -q "^five$" "$B/edit.md" && grep -q "^thirty$" "$B/edit.md"; check $? "whole-file rewrite with one changed line still merges"

# Three saves from the same version at once: A, B and an API client.
lines $'\n' > "$A/three.md"; settle
v=$(curl -s "$DRIVE_URL/d/$DRIVE/stat?path=/$D/three.md" -H "$AUTH_HEADER" | python3 -c "import json,sys; print(json.load(sys.stdin)['version'])")
python3 - "$A/three.md" "$B/three.md" <<'PY' &
import sys
for p, old, new in [(sys.argv[1], "line 1\n", "one\n"), (sys.argv[2], "line 20\n", "twenty\n")]:
    f = open(p, "r+"); s = f.read(); f.seek(0); f.truncate(); f.write(s.replace(old, new)); f.close()
PY
lines $'\n' | sed 's/^line 40$/forty/' | curl -s -o /dev/null -X PUT --data-binary @- "$DRIVE_URL/d/$DRIVE/write?path=/$D/three.md&base=$v" -H "$AUTH_HEADER"
wait; settle; sleep 2
grep -q "^one$" "$B/three.md" && grep -q "^twenty$" "$A/three.md" && grep -q "^forty$" "$A/three.md" && grep -q "^one$" "$A/three.md"; check $? "three saves at once: all three edits kept"

echo "A status: merged $(stat_of "$CACHE_A" merged), conflicts $(stat_of "$CACHE_A" conflicts); B status: merged $(stat_of "$CACHE_B" merged), conflicts $(stat_of "$CACHE_B" conflicts)"
[ "$fails" = 0 ] && echo "PASS merge" || { echo "FAIL merge ($fails)"; exit 1; }
