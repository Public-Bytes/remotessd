#!/usr/bin/env bash
# Big-file edit and insert on two mounts. Copies a 1 GiB random file in through MOUNT_A, then:
#   edit:   overwrites 1 MiB in place at 512 MiB + 4097
#   insert: inserts 1 MiB at 300 MiB + 12345, rewriting the tail in place (as a program would)
# After each change only the changed chunks may be uploaded (at most UPLOAD_MAX bytes), and MOUNT_B
# must read the exact new content (sha256). Before the insert check, MOUNT_B's cache is wiped.
#   BIG_SIZE     file size in bytes (default: 1 GiB)
#   UPLOAD_MAX   most bytes an edit or insert may upload (default: 10 MB)
# Needs about 3 x BIG_SIZE free in WORK for reference copies.
. "$(dirname "$0")/lib.sh"
SIZE=${BIG_SIZE:-$((1024 * 1024 * 1024))}; UPLOAD_MAX=${UPLOAD_MAX:-10000000}
L=$WORK/bigfile; mkdir -p "$L"; RUN=bigfile-$$; A=$MOUNT_A/$RUN; B=$MOUNT_B/$RUN; mkdir -p "$A"
fail=0
up() { curl -s "$STATS_A/stats" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("misc", {}).get("bytesUp", 0))'; }
sha() { sha256sum "$1" | cut -d' ' -f1; }
check_upload() { # <label> <bytes before>
  local n=$(( $(up) - $2 )); echo "$1 uploaded $n bytes"
  [ $n -le "$UPLOAD_MAX" ] || { echo "FAIL $1 uploaded more than $UPLOAD_MAX bytes"; fail=1; }
}
check_b() { # <label> <reference file>
  local t0 want got; t0=$(now); want=$(sha "$2"); got=$(sha "$B/big.bin")
  if [ "$got" = "$want" ]; then echo "ok   $1: sha256 on the other mount matches (read in $(since "$t0") s)"
  else echo "FAIL $1: sha256 on the other mount $got, want $want"; fail=1; fi
}
head -c "$SIZE" /dev/urandom > "$L/big.orig"
t0=$(now); cp "$L/big.orig" "$A/big.bin" && drain "$CACHE_A" 3000s > /dev/null; echo "copied $SIZE bytes in and uploaded in $(since "$t0") s"
echo "edit: overwrite 1 MiB at 512 MiB + 4097"
head -c 1048576 /dev/urandom > "$L/patch.bin"
OFF=$((512 * 1024 * 1024 + 4097))
cp "$L/big.orig" "$L/big.v2"; dd if="$L/patch.bin" of="$L/big.v2" bs=1M seek=$OFF oflag=seek_bytes conv=notrunc status=none
u0=$(up); t0=$(now)
dd if="$L/patch.bin" of="$A/big.bin" bs=1M seek=$OFF oflag=seek_bytes conv=notrunc status=none; echo "edit saved in $(since "$t0") s"
drain "$CACHE_A" > /dev/null; check_upload edit "$u0"
[ "$(sha "$A/big.bin")" = "$(sha "$L/big.v2")" ] && echo "ok   edit: sha256 on this mount" || { echo "FAIL edit: sha256 on this mount"; fail=1; }
sleep 1; check_b edit "$L/big.v2"
echo "insert: 1 MiB at 300 MiB + 12345"
head -c 1048576 /dev/urandom > "$L/ins.bin"
OFF=$((300 * 1024 * 1024 + 12345))
python3 - "$L/big.v2" "$L/big.v3" "$L/ins.bin" $OFF <<'PY'
import shutil, sys
src, dst, ins, off = sys.argv[1], sys.argv[2], open(sys.argv[3], "rb").read(), int(sys.argv[4])
with open(src, "rb") as s, open(dst, "wb") as d:
    d.write(s.read(off)); d.write(ins); shutil.copyfileobj(s, d, 1 << 24)
PY
u0=$(up); t0=$(now)
python3 - "$A/big.bin" "$L/ins.bin" $OFF "$L" <<'PY'
# Insert in place: keep the tail, write the new bytes, write the tail after them.
import shutil, sys, tempfile
path, ins, off, tmp = sys.argv[1], open(sys.argv[2], "rb").read(), int(sys.argv[3]), sys.argv[4]
with open(path, "r+b") as f, tempfile.TemporaryFile(dir=tmp) as tail:
    f.seek(off); shutil.copyfileobj(f, tail, 1 << 24)
    f.seek(off); f.write(ins); tail.seek(0); shutil.copyfileobj(tail, f, 1 << 24)
PY
echo "insert saved in $(since "$t0") s"
drain "$CACHE_A" > /dev/null; check_upload insert "$u0"
[ "$(sha "$A/big.bin")" = "$(sha "$L/big.v3")" ] && echo "ok   insert: sha256 on this mount" || { echo "FAIL insert: sha256 on this mount"; fail=1; }
mount_down "$MOUNT_B" "$CACHE_B"; rm -rf "$CACHE_B"; mount_up "$MOUNT_B" "$CACHE_B" "$STATS_B"; sleep 1
dd if="$B/big.bin" of="$L/part.out" bs=64K skip=$((700 * 16)) count=1 status=none
dd if="$L/big.v3" of="$L/part.ref" bs=64K skip=$((700 * 16)) count=1 status=none
cmp -s "$L/part.out" "$L/part.ref" && echo "ok   partial read at 700 MiB with an empty cache" || { echo "FAIL partial read"; fail=1; }
check_b insert "$L/big.v3"
rm -rf "$L"
[ $fail = 0 ] && echo "PASS big file edit and insert" || { echo "FAIL big file edit and insert"; exit 1; }
