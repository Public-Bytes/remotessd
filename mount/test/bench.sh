#!/usr/bin/env bash
# Benchmark: git clone, npm install into an empty node_modules, npm install again, and grep -r,
# on MOUNT_A (fresh cache) or on a local folder, printing for each step:
#   finish     when the command returned
#   uploaded   when everything it wrote was also on the drive (mount only)
#   requests   network requests the mount made (mount only)
#   load       1-minute load average before / at finish / after upload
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
  local l0 s rc f l1 up=- req=- l2
  l0=$(cut -d' ' -f1 /proc/loadavg); s=$(now)
  "$@" > "$WORK/bench-$TAG-$name.log" 2>&1; rc=$?
  f=$(since "$s"); l1=$(cut -d' ' -f1 /proc/loadavg)
  if [ "$WHERE" = mount ]; then
    drain "$CACHE_A" 3000s > /dev/null; up=$(since "$s")
    req=$(st 0 | python3 -c 'import json,sys; print(json.load(sys.stdin)["netTotal"])')
  fi
  l2=$(cut -d' ' -f1 /proc/loadavg)
  echo "$WHERE $TAG $name rc=$rc finish=${f}s uploaded=${up}s requests=$req load=$l0/$l1/$l2" | tee -a "$RESULTS"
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
step grep grep -r --include=*.ts -l "export function" .
[ "$WHERE" = local ] && rm -rf "$D"
