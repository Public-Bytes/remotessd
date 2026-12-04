#!/usr/bin/env bash
# Runs the Worker's integration suites against a local `wrangler dev` (no Cloudflare account, no network): the same
# source as production, with local Durable Objects, R2 and D1. CI runs this; run it the same way on a machine with
# Node 22: `bash scripts/ci-integration.sh` (set WRANGLER to a wrangler command to use an installed one, e.g.
# WRANGLER=/path/to/node_modules/.bin/wrangler, and PORT if 8787 is taken). On exit it removes the generated
# worker/wrangler.ci.jsonc and its test-only worker/.dev.vars, and puts back a worker/.dev.vars that was there before.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT/worker"
W=${WRANGLER:-npx --yes wrangler@4.171.0}
PORT=${PORT:-8787}
export BASE=http://localhost:$PORT TEST_KEY=testkey123 ADMIN_KEY=adminkey123 DEV_KEY=devkey123 DRIVE_KEY=devkey123 QUICK=1
STATE=$(mktemp -d) LOG=$(mktemp) VARS=$(mktemp)
PID=
HAD_VARS=0
[ -e .dev.vars ] && cp -p .dev.vars "$VARS" && HAD_VARS=1
cleanup() {
  [ -n "$PID" ] && kill "$PID" 2>/dev/null || true
  rm -f "$ROOT/worker/wrangler.ci.jsonc" "$ROOT/worker/.dev.vars"
  [ "$HAD_VARS" = 1 ] && cp -p "$VARS" "$ROOT/worker/.dev.vars"
  rm -rf "$STATE" "$LOG" "$VARS"
}
trap cleanup EXIT

# The dev config with a placeholder D1 id (local D1 needs none), a second bucket for the copy of file contents,
# and an empty web build (the Worker serves the app's files from ../web/dist, which these suites don't use).
sed -e 's#<your D1 database id>#00000000-0000-0000-0000-000000000000#' \
    -e 's#"r2_buckets": \[#"r2_buckets": [{ "binding": "CHUNKS_COPY", "bucket_name": "remotessd-test-copy" }, #' wrangler.dev.jsonc > wrangler.ci.jsonc
mkdir -p ../web/dist && [ -e ../web/dist/index.html ] || echo ok > ../web/dist/index.html
printf 'KEY=%s\nADMIN_KEY=%s\nTEST_KEY=%s\n' "$DEV_KEY" "$ADMIN_KEY" "$TEST_KEY" > .dev.vars
$W d1 migrations apply remotessd-test-db --local -c wrangler.ci.jsonc --persist-to "$STATE" > /dev/null

# Two servers. The first has the default timers, for the suites that count operations (background work would
# add to the counts). The second has short timers, so the suites that wait for cleanup, packing and retention
# finish in minutes. Left out: test-accounts "restore" (needs Durable Object point-in-time recovery, which local
# storage doesn't have), "expiry" (waits 5 minutes), and the suites that need Stripe, GitHub or a large drive
# (test-billing, test-checkout, test-clone, test-capacity).
BASEVARS=(NEW_EMAIL_PER_IP_HOURLY:500 CHUNK_CHECK_SAMPLE:5 ALERT_EMAIL:ops@example.com)
SHORT=(OFFLOAD_DELAY_MS:3000 PACK_WAIT_MS:5000 HOT_BYTES:200000 VERSION_RETENTION_MS:15000 CHUNK_GRACE_MS:10000 CHUNK_SWEEP_MS:30000)
start() { # [--var name:value]...
  [ -n "$PID" ] && { kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; }
  $W dev -c wrangler.ci.jsonc --local --port "$PORT" --inspector-port $((PORT + 500)) --persist-to "$STATE" --var "${BASEVARS[@]}" "$@" > "$LOG" 2>&1 &
  PID=$!
  for _ in $(seq 90); do curl -sf "$BASE/__health" > /dev/null && return; sleep 1; done
  echo "wrangler dev did not start"; tail -30 "$LOG"; exit 1
}
FAILED=0
run() { echo "=== $*"; "$@" || { FAILED=1; echo "FAILED: $*"; }; }

start
cd "$ROOT"
run node worker/test/test-accounts.mjs signup,revoke,limited,refused,metering,quota,agentundo,ticket
run node worker/test/test-metering.mjs
run node worker/test/test-ops.mjs
run node worker/test/test-operations.mjs
cd worker && start --var "${SHORT[@]}" && cd "$ROOT"
run node worker/test/test-security.mjs
RETENTION_MS=15000 run node worker/test/test-versions.mjs
WRANGLER_LOG=$LOG run node worker/test/test-chunkcheck.mjs
# The real-path check needs the key of a test drive in a Worker secret, so make the drive, then restart with the key.
SYNTH_KEY=$(MAKE_KEY=1 node worker/test/test-synthetic.mjs | tail -1)
cd worker && start --var "${SHORT[@]}" --var "SYNTH_KEY:$SYNTH_KEY" && cd "$ROOT"
SYNTH_KEY=$SYNTH_KEY run node worker/test/test-synthetic.mjs
exit $FAILED
