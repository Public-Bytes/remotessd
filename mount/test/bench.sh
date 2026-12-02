#!/usr/bin/env bash
# Benchmark: git clone, npm install into an empty node_modules, npm install again, git status, and
# grep -r twice, on MOUNT_A (fresh cache) or on a local folder. On the mount, the first grep runs after
# a remount with an empty cache (cold), the second right after it (warm). Printed for each step:
#   finish     when the command returned
#   uploaded   when everything it wrote was also on the drive (mount only)
#   requests   network requests the mount made (mount only)
#   up, down   request and response body bytes the mount sent and received, after compression (mount only)
#   load       1-minute load average before / at finish / after upload
# The mount's full counters for each step, with the time spent per FUSE request (fuseMs), are kept in
# WORK/bench-<tag>-<step>-stats.json.
#   usage: bench.sh mount|local [tag]
#   BENCH_REPO   repository (default: https://github.com/microsoft/TypeScript.git, about 75k files with node_modules)
#   LOCAL_DIR    local folder for "local" (default: WORK/bench-local)
#   RESULTS      where the result lines are appended (default: WORK/bench.txt)
. "$(dirname "$0")/lib.sh"
WHERE=${1:?usage: bench.sh mount|local [tag]}; TAG=${2:-run}
BENCH_REPO=${BENCH_REPO:-https://github.com/microsoft/TypeScript.git}
RESULTS=${RESULTS:-$WORK/bench.txt}
GITC=(-c checkout.workers=32 -c checkout.thresholdForParallelism=0)
NPM=(npm install --no-audit --no-fund --ignore-scripts)
st() { curl -s "$STATS_A/stats?reset=$1"; }
step() {
  local name=$1; shift
  [ "$WHERE" = mount ] && st 1 > /dev/null
  local l0 s rc f l1 up=- req=- by="- -" l2
  l0=$(cut -d' ' -f1 /proc/loadavg); s=$(now)
  "$@" > "$WORK/bench-$TAG-$name.log" 2>&1; rc=$?
  f=$(since "$s"); l1=$(cut -d' ' -f1 /proc/loadavg)
  if [ "$WHERE" = mount ]; then
    drain "$CACHE_A" 3000s > /dev/null; up=$(since "$s")
    st 0 > "$WORK/bench-$TAG-$name-stats.json"
    read -r req by < <(python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); m=s["misc"]; print(s["netTotal"], m.get("bytesUp", 0), m.get("bytesDown", 0))' "$WORK/bench-$TAG-$name-stats.json")
  fi
  l2=$(cut -d' ' -f1 /proc/loadavg)
  echo "$WHERE $TAG $name rc=$rc finish=${f}s uploaded=${up}s requests=$req up=${by% *} down=${by#* } load=$l0/$l1/$l2" | tee -a "$RESULTS"
}
case $WHERE in
local) D=${LOCAL_DIR:-$WORK/bench-local}; rm -rf "$D"; mkdir -p "$D" ;;
mount) mount_down "$MOUNT_A" "$CACHE_A"; rm -rf "$CACHE_A"; mount_up "$MOUNT_A" "$CACHE_A" "$STATS_A" || exit 1; D=$MOUNT_A/bench-$TAG; mkdir -p "$D" ;;
*) echo "usage: $0 mount|local [tag]" >&2; exit 2 ;;
esac
cd "$D" || exit 1
step clone git "${GITC[@]}" clone -q --depth 1 "$BENCH_REPO" repo
cd repo || exit 1
step npm-clean "${NPM[@]}"
step npm-again "${NPM[@]}"
step git-status git status --porcelain
if [ "$WHERE" = mount ]; then
  cd / && mount_down "$MOUNT_A" "$CACHE_A" && rm -rf "$CACHE_A" && mount_up "$MOUNT_A" "$CACHE_A" "$STATS_A" || exit 1
  cd "$D/repo" || exit 1
fi
step grep-cold grep -r --include=*.ts -l "export function" .
step grep-warm grep -r --include=*.ts -l "export function" .
if [ "$WHERE" = local ]; then rm -rf "$D"; fi
