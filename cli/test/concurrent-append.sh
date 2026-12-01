#!/usr/bin/env bash
# Concurrent appends through the CLI: two clients each append a line 50 times with safe writes
# (cat -v to get content and version, then put --if-unchanged; retry on exit code 4).
# The file must end with all 100 lines. Needs REMOTESSD_URL and REMOTESSD_KEY.
set -u
CLI="node $(cd "$(dirname "$0")/.." && pwd)/remotessd.mjs"
F=/concurrent-append-$(date +%s).txt
N=${N:-50}
$CLI put "$F" --if-absent < /dev/null >/dev/null || exit 1

append() { # $1 = client name
  local tmp; tmp=$(mktemp -d); local retries=0
  for i in $(seq 1 "$N"); do
    while :; do
      $CLI cat -v "$F" > "$tmp/c" 2> "$tmp/v" || { cat "$tmp/v"; exit 1; }
      v=$(awk '/^version /{print $2}' "$tmp/v")
      echo "$1 line $i" >> "$tmp/c"
      $CLI put "$F" "$tmp/c" --if-unchanged "$v" > /dev/null 2>&1; rc=$?
      [ $rc -eq 0 ] && break
      [ $rc -eq 4 ] || { echo "$1: put failed with exit $rc"; exit 1; }
      retries=$((retries + 1))
    done
  done
  echo "$1 done, $retries conflicts retried"
  rm -rf "$tmp"
}
append A & a=$!
append B & b=$!
wait $a; ra=$?; wait $b; rb=$?
$CLI cat "$F" > /tmp/concurrent-append-result.txt
lines=$(wc -l < /tmp/concurrent-append-result.txt); uniq=$(sort -u /tmp/concurrent-append-result.txt | wc -l)
ver=$($CLI stat "$F" | awk '/^version/{print $2}')
echo "file $F: $lines lines, $uniq distinct, version $ver"
for c in A B; do for i in $(seq 1 "$N"); do grep -qx "$c line $i" /tmp/concurrent-append-result.txt || { echo "missing: $c line $i"; exit 1; }; done; done
# each client's own lines must be in order
for c in A B; do grep "^$c " /tmp/concurrent-append-result.txt | awk '{print $3}' | sort -nc || exit 1; done
if [ $ra -eq 0 ] && [ $rb -eq 0 ] && [ "$lines" -eq $((2 * N)) ] && [ "$uniq" -eq $((2 * N)) ]; then echo "PASS concurrent append (CLI): all $((2 * N)) lines present"; else echo "FAIL concurrent append (CLI)"; exit 1; fi
