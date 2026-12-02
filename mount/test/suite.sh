#!/usr/bin/env bash
# Runs the regression suite on fresh mounts MOUNT_A and MOUNT_B and prints PASS/FAIL per test.
# Tests that need more setup run only when it is given: refused.sh (RO_KEY), net-drop.sh (NET_USER),
# pjdfstest.sh, workloads.sh and bigfile.sh (SUITE_LONG=1).
. "$(dirname "$0")/lib.sh"
T=$TEST_DIR; R=$$
"$T/mounts.sh" fresh > /dev/null || exit 1
echo "load $(loadavg)"
t() { local name=$1; shift; echo "== $name"; "$@" 2>&1 | tail -n "${TAIL:-12}"; [ "${PIPESTATUS[0]}" = 0 ] || FAILED="$FAILED $name"; }
FAILED=""
t writeback-smoke "$T/writeback-smoke.sh" "s$R"
t links "$T/links.sh"
t git-lock "$T/git-lock.sh"
t sqlite python3 "$T/sqlite.py" "$MOUNT_A/sqlite-$R"
t conflict "$T/conflict.sh"
t merge "$T/merge.sh"
t visibility python3 "$T/visibility.py" "$MOUNT_A/vis-$R" "$MOUNT_B/vis-$R" 40
t atomic-save python3 "$T/atomic-save.py" "$MOUNT_A/atomic-$R" "$MOUNT_B/atomic-$R" 500 2
for s in 4 10 20; do t "crash-$s" "$T/crash.sh" "$s"; done
for m in truncate corrupt; do t "journal-$m" "$T/journal-damage.sh" "$m"; done
[ -n "${RO_KEY:-}" ] && t refused "$T/refused.sh"
[ -n "${NET_USER:-}" ] && t net-drop "$T/net-drop.sh"
if [ -n "${SUITE_LONG:-}" ]; then
  t atomic-load "$T/atomic-load.sh" 2000 2
  t workloads "$T/workloads.sh"
  t bigfile "$T/bigfile.sh"
  t pjdfstest "$T/pjdfstest.sh"
fi
echo "load $(loadavg)"
"$T/mounts.sh" down > /dev/null
[ -z "$FAILED" ] && echo "SUITE PASS" || { echo "SUITE FAIL:$FAILED"; exit 1; }
