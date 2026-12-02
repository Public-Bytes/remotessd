#!/usr/bin/env bash
# POSIX conformance with pjdfstest, run as root in a folder on MOUNT_A and in a local folder, then
# compared: a failure on the mount that also fails locally is not the mount's. Mount-only failures
# are sorted by cause (pjd-compare.py); the test fails on any cause outside what the drive doesn't
# support (docs/mount.md, "What the mount doesn't support"; on macOS the Mac-only items too).
#   PJD_DIR    a built pjdfstest checkout (default: clone and build https://github.com/pjd/pjdfstest in WORK)
#   LOCAL_DIR  local folder for the reference run (default: WORK/pjd-local)
. "$(dirname "$0")/lib.sh"
PJD_DIR=${PJD_DIR:-$WORK/pjdfstest}
if [ ! -x "$PJD_DIR/pjdfstest" ]; then
  git clone -q https://github.com/pjd/pjdfstest.git "$PJD_DIR" && (cd "$PJD_DIR" && autoreconf -ifs > /dev/null 2>&1 && ./configure > /dev/null && make pjdfstest > /dev/null) || { echo "could not build pjdfstest"; exit 2; }
fi
LOCAL_DIR=${LOCAL_DIR:-$WORK/pjd-local}
M=$MOUNT_A/pjd-$$; rm -rf "$LOCAL_DIR"; mkdir -p "$M" "$LOCAL_DIR"
t0=$(now); (cd "$M" && timeout 3600 prove -rv "$PJD_DIR/tests" > "$WORK/pjd-mount.txt" 2>&1); echo "mount run: $(tail -1 "$WORK/pjd-mount.txt") ($(since "$t0") s)"
(cd "$LOCAL_DIR" && timeout 3600 prove -rv "$PJD_DIR/tests" > "$WORK/pjd-local.txt" 2>&1); echo "local run: $(tail -1 "$WORK/pjd-local.txt")"
MAC=; [ "$(uname)" = Darwin ] && MAC=--macos
python3 "$TEST_DIR/pjd-compare.py" $MAC "$WORK/pjd-mount.txt" "$WORK/pjd-local.txt"; rc=$?
rm -rf "$LOCAL_DIR"
[ $rc = 0 ] && echo "PASS pjdfstest" || { echo "FAIL pjdfstest"; exit 1; }
