#!/usr/bin/env bash
# Upload priority under a backlog: a large git clone on MOUNT_A fills its upload queue, then
#   - small saves on MOUNT_A are timed until MOUNT_B reads them (visibility.py: p50, p90, max);
#   - a commit in another repository on MOUNT_A, and a `git config` change, are timed until
#     MOUNT_B reads the new ref and config (the lock renames reach the drive).
# The same measurements without a backlog are the baseline (visibility.py alone).
#   usage: backlog.sh [rounds]
#   LOAD_REPO    repository cloned as load (default: https://github.com/microsoft/TypeScript.git)
#   BACKLOG_MIN  pending records to wait for before measuring (default: 3000)
. "$(dirname "$0")/lib.sh"
N=${1:-30}
LOAD_REPO=${LOAD_REPO:-https://github.com/microsoft/TypeScript.git}
BACKLOG_MIN=${BACKLOG_MIN:-3000}
RUN=backlog-$$; A=$MOUNT_A/$RUN; B=$MOUNT_B/$RUN; mkdir -p "$A"
fail=0
# A small repository to commit in, on the drive before the load starts.
git init -q -b main "$A/small" && cd "$A/small" || exit 1
echo one > f.txt && git add f.txt && git -c user.name=t -c user.email=t@example.com commit -qm one
drain "$CACHE_A" 120s > /dev/null
(cd "$A" && git -c checkout.workers=32 -c checkout.thresholdForParallelism=0 clone -q --depth 1 "$LOAD_REPO" load > "$WORK/$RUN-clone.log" 2>&1) &
CL=$!
t0=$(now)
while :; do
  p=$(pending "$CACHE_A"); [ "${p:-0}" -ge "$BACKLOG_MIN" ] && break
  kill -0 $CL 2>/dev/null || break
  [ "$(since "$t0" | cut -d. -f1)" -ge 600 ] && break
  sleep 1
done
echo "backlog: ${p:-?} records pending after $(since "$t0") s"
# wait_for <file on B> <text>: seconds until the file on B contains the text (or 600 s).
wait_for() {
  local s; s=$(now)
  while ! grep -qF "$2" "$1" 2>/dev/null; do
    [ "$(since "$s" | cut -d. -f1)" -ge 600 ] && { echo "timeout"; return 1; }
    sleep 0.02
  done
  echo "$(since "$s")"
}
# The commit runs beside the small saves, so both see the backlog.
(
  cd "$A/small" || exit 1
  echo two >> f.txt
  s=$(now); git -c user.name=t -c user.email=t@example.com commit -qam two; c=$(since "$s")
  sha=$(git rev-parse HEAD)
  echo "commit took ${c} s; ref on the other mount after $(wait_for "$B/small/.git/refs/heads/main" "$sha") s (pending then $(pending "$CACHE_A"))"
  s=$(now); git config test.mark "m$$"; c=$(since "$s")
  echo "git config took ${c} s; config on the other mount after $(wait_for "$B/small/.git/config" "m$$") s"
  cd "$B/small" && git fsck > /dev/null 2>&1 && [ "$(git rev-parse HEAD)" = "$sha" ] && echo "other mount: fsck ok, HEAD matches" || { echo "other mount: repository not consistent"; exit 1; }
) > "$WORK/$RUN-commit.out" 2>&1 &
GC=$!
python3 "$TEST_DIR/visibility.py" "$A/vis" "$B/vis" "$N" 300 || fail=1
wait $GC || fail=1
cat "$WORK/$RUN-commit.out"
echo "pending at the end: $(pending "$CACHE_A")"
wait $CL; echo "clone rc=$? after $(since "$t0") s"
[ $fail = 0 ] && echo "PASS backlog" || { echo "FAIL backlog"; exit 1; }
