#!/usr/bin/env bash
# Backs up the accounts database (D1): records the Time Travel bookmark for now and writes a full SQL
# export. With BACKUP_BUCKET set, the export is also stored in that R2 bucket under d1/.
# Usage: ops/d1-backup.sh [-c wrangler.jsonc] [database-name]      (run from do-proto/)
# Env:   OUT_DIR (default ./backups), BACKUP_BUCKET (optional R2 bucket for off-site copies)
# Restore: see docs/OPERATIONS.md, "Restore the accounts database".
set -euo pipefail
CONFIG=wrangler.jsonc
if [ "${1:-}" = "-c" ]; then CONFIG=$2; shift 2; fi
DB=${1:-remotessd-db}
OUT_DIR=${OUT_DIR:-./backups}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"

echo "Time Travel bookmark for $STAMP:"
timeout 120 npx wrangler d1 time-travel info "$DB" -c "$CONFIG" | tee "$OUT_DIR/$DB-$STAMP.bookmark.txt"

FILE="$OUT_DIR/$DB-$STAMP.sql"
# An export blocks other queries to the database while it runs; run it at a quiet hour.
timeout 900 npx wrangler d1 export "$DB" --remote -c "$CONFIG" --output "$FILE"
chmod 600 "$FILE"
gzip -9 "$FILE"
echo "Export: $FILE.gz ($(wc -c < "$FILE.gz") bytes)"

if [ -n "${BACKUP_BUCKET:-}" ]; then
  timeout 300 npx wrangler r2 object put "$BACKUP_BUCKET/d1/$DB-$STAMP.sql.gz" --file "$FILE.gz" --remote -c "$CONFIG"
  echo "Stored in R2: $BACKUP_BUCKET/d1/$DB-$STAMP.sql.gz"
fi
# Exports hold email addresses: keep them no longer than 30 days (docs/OPERATIONS.md, "Deletion requests").
find "$OUT_DIR" -name "$DB-*.sql.gz" -mtime +30 -delete
