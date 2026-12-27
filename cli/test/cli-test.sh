#!/usr/bin/env bash
# Basic tests for every remotessd command and its exit codes. Needs REMOTESSD_URL and REMOTESSD_KEY.
set -u
CLI="node $(cd "$(dirname "$0")/.." && pwd)/remotessd.mjs"
T=$(mktemp -d); D=/clitest-$(date +%s); fails=0
export REMOTESSD_CONFIG_DIR=$T/cfg
check() { # name, expected exit, command...
  local name=$1 want=$2; shift 2
  "$@" > "$T/out" 2> "$T/err"; local rc=$?
  if [ $rc -eq "$want" ]; then echo "PASS $name"; else echo "FAIL $name (exit $rc, want $want): $(head -c 200 "$T/err")"; fails=$((fails+1)); fi
}
expect() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails+1)); fi; }

# login saves a key (from stdin) and later commands work without env vars
K=$REMOTESSD_KEY U=$REMOTESSD_URL; unset REMOTESSD_KEY REMOTESSD_URL
check "ls before login exits 2" 2 $CLI ls /
check "login with a wrong key exits 5" 5 bash -c "echo wrong | $CLI login --url $U"
check "login reads the key from stdin" 0 bash -c "echo $K | $CLI login --url $U --drive main"
expect "config file is mode 600" '[ "$(stat -c %a $T/cfg/config.json)" = 600 ]'
check "help" 0 $CLI help
check "unknown command exits 2" 2 $CLI frobnicate

check "mkdir" 0 $CLI mkdir $D
check "mkdir of existing exits 4" 4 $CLI mkdir $D
check "mkdir without parent exits 3" 3 $CLI mkdir $D/x/y
check "mkdir -p" 0 $CLI mkdir -p $D/x/y
check "mkdir -p existing" 0 $CLI mkdir -p $D/x/y
printf 'hello\nworld\n' > $T/small.txt
check "cp local to drive" 0 $CLI cp $T/small.txt :$D/small.txt
check "cp into a drive folder (trailing slash)" 0 $CLI cp $T/small.txt :$D/x/
check "cp missing local file exits 3" 3 $CLI cp $T/nope :$D/nope
check "cp with no drive side exits 2" 2 $CLI cp $T/small.txt $T/other
check "cat" 0 $CLI cat $D/small.txt; expect "cat output matches" 'cmp -s $T/out $T/small.txt'
check "cat -v" 0 $CLI cat -v $D/small.txt; expect "cat -v prints version 1 on stderr" 'grep -qx "version 1" $T/err'
check "cat --range" 0 $CLI cat --range 6-10 $D/small.txt; expect "range bytes" '[ "$(cat $T/out)" = world ]'
check "cat missing exits 3" 3 $CLI cat $D/missing
check "cat folder exits 1" 1 $CLI cat $D
check "stat" 0 $CLI stat $D/small.txt; expect "stat shows size 12" 'grep -qx "size: 12" $T/out'
check "stat --json" 0 $CLI stat --json $D/small.txt; expect "stat json has version" 'grep -q "\"version\": 1" $T/out'
check "ls" 0 $CLI ls $D; expect "ls lists entries" '[ "$(cat $T/out | tr "\n" " ")" = "small.txt x/ " ]'
check "ls -l" 0 $CLI ls -l $D; expect "ls -l shows kinds" 'grep -q "^dir" $T/out && grep -q "^file" $T/out'
check "ls --json" 0 $CLI ls --json $D
check "ls of a file" 0 $CLI ls $D/small.txt
check "ls missing exits 3" 3 $CLI ls $D/none
check "put from stdin" 0 bash -c "echo v2 | $CLI put $D/small.txt"; expect "put prints the version" 'grep -qx "version 2" $T/out'
check "put --if-unchanged with stale version exits 4" 4 bash -c "echo v3 | $CLI put $D/small.txt --if-unchanged 1"
check "put --if-unchanged with current version" 0 bash -c "echo v3 | $CLI put $D/small.txt --if-unchanged 2"
check "put --if-absent on existing file exits 4" 4 bash -c "echo x | $CLI put $D/small.txt --if-absent"
check "put --if-absent on new file" 0 bash -c "echo x | $CLI put $D/new.txt --if-absent"
check "put --if-unchanged non-number exits 2" 2 bash -c "echo x | $CLI put $D/small.txt --if-unchanged abc"
check "put a file argument" 0 $CLI put $D/from-file.txt $T/small.txt
check "search content" 0 $CLI search --path $D world; expect "search shows file:line:text" 'grep -q "from-file.txt:2:world" $T/out'
check "search --in name" 0 $CLI search --path $D --in name new; expect "name hit" 'grep -qx "$D/new.txt" $T/out'
check "search with no hit exits 3" 3 $CLI search --path $D zzzzqqq
check "search --json" 0 $CLI search --json --path $D hello
# File history: versions, old reads, revert, delete and undelete.
for x in one two three; do echo $x | $CLI put $D/hist.txt > /dev/null; done
check "versions" 0 $CLI versions $D/hist.txt; expect "versions lists current v3 and two older" 'grep -q "^current *v3" $T/out && [ "$(grep -c "^[0-9]" $T/out)" -eq 2 ]'
check "versions --json" 0 $CLI versions --json $D/hist.txt
VID1=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).versions.find((v) => v.version === 1).vid)' $T/out 2>/dev/null)
check "cat --version 1" 0 $CLI cat --version 1 $D/hist.txt; expect "old content" '[ "$(cat $T/out)" = one ]'
check "cat -v --vid" 0 $CLI cat -v --vid "$VID1" $D/hist.txt; expect "old content and its version" '[ "$(cat $T/out)" = one ] && grep -qx "version 1" $T/err'
check "cat --version that never existed exits 3" 3 $CLI cat --version 99 $D/hist.txt
check "cat --version non-number exits 2" 2 $CLI cat --version x $D/hist.txt
check "revert with a stale --if-unchanged exits 4" 4 $CLI revert --if-unchanged 1 $D/hist.txt "$VID1"
check "revert" 0 $CLI revert --if-unchanged 3 $D/hist.txt "$VID1"; expect "revert makes version 4" 'grep -qx "version 4" $T/out && [ "$($CLI cat $D/hist.txt)" = one ]'
check "versions after revert" 0 $CLI versions $D/hist.txt; expect "current is a restore" 'grep -q "^current *v4 .*restore$" $T/out'
check "revert an unknown vid exits 3" 3 $CLI revert $D/hist.txt 999999999
check "undelete an existing file exits 4" 4 $CLI undelete $D/hist.txt
check "rm history file" 0 $CLI rm $D/hist.txt
check "deleted" 0 $CLI deleted $D; expect "deleted lists the file" 'grep -q " $D/hist.txt$" $T/out'
check "deleted --json" 0 $CLI deleted --json $D; expect "json has the last version" 'grep -q "\"version\": 4" $T/out'
check "versions of a deleted file" 0 $CLI versions $D/hist.txt; expect "tombstone and no current" 'grep -q "deleted$" $T/out && ! grep -q "^current" $T/out'
check "undelete" 0 $CLI undelete $D/hist.txt; expect "undelete brings the content back" '[ "$($CLI cat $D/hist.txt)" = one ]'
check "deleted after undelete" 0 $CLI deleted $D; expect "file no longer listed" '! grep -q "hist.txt" $T/out'
check "undelete with nothing to bring back exits 3" 3 $CLI undelete $D/never.txt
check "rm the file again" 0 $CLI rm $D/hist.txt
check "empty-deleted without a path exits 2" 2 $CLI empty-deleted
check "empty-deleted" 0 $CLI empty-deleted $D; expect "empty-deleted reports what it removed" 'grep -q "^removed [1-9][0-9]* saved versions" $T/out'
check "deleted after empty-deleted" 0 $CLI deleted $D; expect "nothing is listed" '! grep -q "hist.txt" $T/out'
check "undelete after empty-deleted exits 3" 3 $CLI undelete $D/hist.txt
check "mv file" 0 $CLI mv $D/new.txt $D/x/renamed.txt
check "mv missing exits 3" 3 $CLI mv $D/new.txt $D/x/again.txt
check "mv folder" 0 $CLI mv $D/x $D/z; expect "moved folder content" '$CLI cat $D/z/renamed.txt >/dev/null 2>&1'
check "rm file" 0 $CLI rm $D/from-file.txt
check "rm missing exits 3" 3 $CLI rm $D/from-file.txt
check "rm -f missing" 0 $CLI rm -f $D/from-file.txt
check "rm non-empty folder exits 4" 4 $CLI rm $D/z
check "rm -r folder tree" 0 $CLI rm -r $D/z
check "stat after rm -r exits 3" 3 $CLI stat $D/z/y

# Big files: 13 MB (4 parts) both ways, stdin and stdout too.
head -c 13631489 /dev/urandom > $T/big.bin
check "cp big file to drive (chunked)" 0 $CLI cp $T/big.bin :$D/big.bin
check "cp big file from drive (ranges)" 0 $CLI cp :$D/big.bin $T/big.back; expect "big file round trip is identical" 'cmp -s $T/big.bin $T/big.back'
check "cp big file to stdout" 0 bash -c "$CLI cp :$D/big.bin - > $T/big.stdout"; expect "stdout copy identical" 'cmp -s $T/big.bin $T/big.stdout'
check "cat big file" 0 bash -c "$CLI cat $D/big.bin > $T/big.cat"; expect "cat big identical" 'cmp -s $T/big.bin $T/big.cat'
check "cat --range across a chunk edge" 0 bash -c "$CLI cat --range 4194300-4194310 $D/big.bin > $T/edge"; expect "edge bytes match" 'cmp -s $T/edge <(tail -c +4194301 $T/big.bin | head -c 11)'
check "cp from stdin" 0 bash -c "cat $T/big.bin | $CLI cp - :$D/big2.bin"
check "big safe put with stale version exits 4" 4 $CLI put $D/big.bin $T/big.bin --if-unchanged 7
check "cp to a local folder" 0 $CLI cp :$D/big2.bin $T/; expect "copied into folder" 'cmp -s $T/big.bin $T/big2.bin'
(timeout 15 $CLI watch > $T/watch.out 2>/dev/null &) ; sleep 4
echo w | $CLI put $D/watched.txt > /dev/null; sleep 3
expect "watch prints a change made elsewhere" 'grep -q "commit $D/watched.txt v1" $T/watch.out'
check "rm -r test folder" 0 $CLI rm -r $D
check "watch with a wrong key exits 6" 6 env REMOTESSD_KEY=wrong timeout 20 $CLI watch

check "download of a file over 200 MB in 1 MB chunks" 0 env REMOTESSD_URL=$U REMOTESSD_KEY=$K node "$(dirname "$0")/big-download.mjs"

rm -rf "$T"
[ $fails -eq 0 ] && echo "ALL PASSED" || { echo "$fails FAILED"; exit 1; }
