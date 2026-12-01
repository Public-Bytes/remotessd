#!/usr/bin/env bash
# Write-back smoke test. Needs two mounts of the same drive, both started with write-back on (the default):
#   MOUNT_A, MOUNT_B   the two mount points
#   CACHE_A            the -cache directory of the mount at MOUNT_A
#   DRIVE_URL, DRIVE_KEY, DRIVE   the drive both mounts use (DRIVE defaults to main)
#   MOUNT_BIN          the remotessd-mount binary (default: ../remotessd-mount)
# usage: writeback-smoke.sh [run-name]
set -u
: "${MOUNT_A:?set MOUNT_A}" "${MOUNT_B:?set MOUNT_B}" "${CACHE_A:?set CACHE_A}" "${DRIVE_URL:?set DRIVE_URL}" "${DRIVE_KEY:?set DRIVE_KEY}"
DRIVE=${DRIVE:-main}
RUN=${1:-$(date +%s)}
A=$MOUNT_A/smoke-$RUN; B=$MOUNT_B/smoke-$RUN
R=${MOUNT_BIN:-$(cd "$(dirname "$0")/.." && pwd)/remotessd-mount}
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
# Account keys (rssd_...) go in Authorization; a dev deployment's shared KEY goes in x-key.
case "$DRIVE_KEY" in rssd_*) AUTH="Authorization: Bearer $DRIVE_KEY" ;; *) AUTH="x-key: $DRIVE_KEY" ;; esac
fail=0; chk(){ if [ "$1" = "$2" ]; then echo "ok   $3"; else echo "FAIL $3: got [$1] want [$2]"; fail=1; fi; }
mkdir -p $A/sub
t0=$(date +%s%N)
for i in $(seq 1 100); do printf "file %d\n" $i > $A/sub/f$i; done
t1=$(date +%s%N); echo "100 small closes: $(( (t1-t0)/1000000 )) ms"
chk "$(cat $A/sub/f42)" "file 42" "read own pending file"
chk "$(ls $A/sub | wc -l)" "100" "listing shows pending files"
chk "$(stat -c %s $A/sub/f42)" "8" "stat size of pending file"
# editor-style save: tmp + rename over
echo v1 > $A/doc.txt; echo v2 > $A/.doc.txt.tmp; mv $A/.doc.txt.tmp $A/doc.txt
chk "$(cat $A/doc.txt)" "v2" "atomic save (pending tmp renamed over pending file)"
chk "$(ls -a $A | grep -c doc.txt.tmp)" "0" "tmp name gone"
# create then delete before upload
echo gone > $A/del.txt; rm $A/del.txt
chk "$(ls $A | grep -c del.txt)" "0" "deleted pending file gone"
# repeated saves
for i in 1 2 3 4 5; do echo save$i > $A/many.txt; done
chk "$(cat $A/many.txt)" "save5" "repeated saves: latest"
# big file
head -c 5000000 /dev/urandom > $TMP/big.bin; cp $TMP/big.bin $A/big.bin
chk "$(cmp $TMP/big.bin $A/big.bin && echo same)" "same" "big pending file reads back"
# fsync waits for the drive
python3 -c "import os;fd=os.open('$A/fs.txt',os.O_CREAT|os.O_WRONLY,0o644);os.write(fd,b'synced');os.fsync(fd);os.close(fd)"
chk "$(curl -s "$DRIVE_URL/d/$DRIVE/read?path=/smoke-$RUN/fs.txt" -H "$AUTH")" "synced" "after fsync the drive has it"
# whole sync
t0=$(date +%s%N); sync $A/..; t1=$(date +%s%N); echo "sync of the mount root: $(( (t1-t0)/1000000 )) ms"
chk "$($R -status -cache "$CACHE_A" | awk '$1=="pending"{print $2}')" "0" "pending 0 after sync"
sleep 1.5
chk "$(cat $B/sub/f42)" "file 42" "other mount sees it after drain"
chk "$(cat $B/doc.txt)" "v2" "other mount: atomic save result"
chk "$(ls $B | grep -c del.txt)" "0" "other mount: deleted file never appears"
chk "$(cat $B/many.txt)" "save5" "other mount: latest save"
chk "$(cmp $TMP/big.bin $B/big.bin && echo same)" "same" "other mount: big file"
chk "$(ls $B/sub | wc -l)" "100" "other mount: listing"
# rename a folder with pending content
mkdir $A/d1; echo in > $A/d1/x; mv $A/d1 $A/d2
chk "$(cat $A/d2/x)" "in" "folder rename after pending write"
sync $A/..; sleep 1.5
chk "$(cat $B/d2/x 2>&1)" "in" "other mount: renamed folder content"
# lock file goes straight through
echo ref > $A/HEAD.lock; mv $A/HEAD.lock $A/HEAD
chk "$(curl -s "$DRIVE_URL/d/$DRIVE/read?path=/smoke-$RUN/HEAD" -H "$AUTH")" "ref" "lock file renamed into place is on the drive at once"
echo "smoke done fail=$fail"
exit $fail
