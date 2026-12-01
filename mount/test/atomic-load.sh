#!/usr/bin/env bash
# Atomic saves read on both mounts while a large git clone runs on the writer's mount, so the
# writer's mount is busy uploading. Every read must be one whole version (see atomic-save.py).
#   usage: atomic-load.sh <saves> [readers per mount]
#   LOAD_REPO   repository to clone as load (default: https://github.com/microsoft/TypeScript.git)
. "$(dirname "$0")/lib.sh"
N=${1:-2000}; NR=${2:-2}
LOAD_REPO=${LOAD_REPO:-https://github.com/microsoft/TypeScript.git}
RUN=atomic-load-$$; mkdir -p "$MOUNT_A/$RUN"
(cd "$MOUNT_A/$RUN" && t0=$(now) && git -c checkout.workers=32 -c checkout.thresholdForParallelism=0 clone -q --depth 1 "$LOAD_REPO" load > "$WORK/$RUN-clone.log" 2>&1; echo "clone rc=$? in $(since "$t0") s") &
CL=$!
sleep 3
python3 "$TEST_DIR/atomic-save.py" "$MOUNT_A/$RUN/at" "$MOUNT_B/$RUN/at" "$N" "$NR"; rc=$?
wait $CL
echo "load average $(loadavg)"
exit $rc
