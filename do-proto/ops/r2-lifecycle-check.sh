#!/usr/bin/env bash
# Sanity check of the chunk bucket's lifecycle rules. The drive deletes chunks itself, after the 30-day
# restore window; an R2 rule that expires or moves objects would break files and restores.
# Passes when no rule deletes objects or changes their storage class. A rule that only aborts
# incomplete multipart uploads is fine (and recommended).
# Usage: ops/r2-lifecycle-check.sh [-c wrangler.jsonc] [bucket]     (run from do-proto/)
set -euo pipefail
CONFIG=wrangler.jsonc
if [ "${1:-}" = "-c" ]; then CONFIG=$2; shift 2; fi
BUCKET=${1:-remotessd-chunks}
OUT=$(timeout 120 npx wrangler r2 bucket lifecycle list "$BUCKET" -c "$CONFIG" 2>&1) || { echo "$OUT"; exit 2; }
echo "$OUT"
BAD=$(echo "$OUT" | grep -iE "^ *action: *(expire|delete|transition|set storage class)|Expire objects|Transition" | grep -viE "multipart" || true)
if [ -n "$BAD" ]; then
  echo "FAIL: $BUCKET has a lifecycle rule that deletes or moves objects. Remove it:"
  echo "  npx wrangler r2 bucket lifecycle remove $BUCKET --name <rule name>"
  exit 1
fi
if ! echo "$OUT" | grep -qi "multipart"; then
  echo "NOTE: no rule aborts incomplete multipart uploads. Optional:"
  echo "  npx wrangler r2 bucket lifecycle add $BUCKET abort-mpu --abort-multipart-days 7"
fi
echo "OK: no lifecycle rule deletes or moves chunks in $BUCKET."
