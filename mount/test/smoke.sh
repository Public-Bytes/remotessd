#!/usr/bin/env bash
# Smoke test of a running mount with a real workload: clone a small repository, git status,
# npm install twice and grep, printing the time of each step and the mount's network/cache counters.
#   MOUNTPOINT   a mounted remoteSSD folder (default: $HOME/remotessd)
#   CACHE        the mount's -cache directory, which holds its control socket (default: ~/.cache/remotessd/mount-main)
#   REPO         repository to clone (default: https://github.com/expressjs/express.git)
set -u
MOUNTPOINT=${MOUNTPOINT:-$HOME/remotessd}
CACHE=${CACHE:-$HOME/.cache/remotessd/mount-main}
REPO=${REPO:-https://github.com/expressjs/express.git}
mountpoint -q "$MOUNTPOINT" || { echo "$MOUNTPOINT is not mounted" >&2; exit 2; }
OUT=$(mktemp)
S() { curl -s --unix-socket "$CACHE/control.sock" http://localhost/stats | python3 -c 'import json,sys;d=json.load(sys.stdin);print("net",d["netTotal"],"hit",d["hitTotal"],json.dumps(d["net"]))'; }
T() { local s; s=$(date +%s.%N); "$@" > "$OUT" 2>&1; local rc=$?; echo "rc=$rc $(echo "$(date +%s.%N) - $s" | bc) s :: $*"; tail -3 "$OUT"; S; }
W="$MOUNTPOINT/smoke-$(date +%s)"; mkdir -p "$W" && cd "$W" || exit 1
# Parallel checkout: each file costs a round trip, so git's default single worker is network-bound.
T git -c checkout.workers=32 -c checkout.thresholdForParallelism=0 clone -q --depth 1 "$REPO" repo
cd repo || exit 1
T git status --porcelain
T npm install --no-audit --no-fund --ignore-scripts
T npm install --no-audit --no-fund --ignore-scripts
T git status --porcelain
T grep -r -c zzzzqqq .
find . | wc -l
rm -f "$OUT"
