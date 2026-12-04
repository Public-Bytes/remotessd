#!/usr/bin/env bash
# Deploys the whole remoteSSD service for one environment from a clean checkout:
#   the app Worker (worker/, entry src/ops.js: web app, account API, drives, server-side clone, releases,
#   health check, metrics and the alert cron), its D1 database and migrations, R2 buckets (chunks, and
#   release files in a bucket of their own) and rate limits; the MCP Worker (mcp) and its OAuth KV
#   namespace; Stripe products, portal and webhook; the signed Linux mount release files and install.sh in
#   R2. Then it smoke-tests the result.
#
#   scripts/deploy.sh staging       workers.dev, request caps on, separate resources (remotessd-staging-*)
#   scripts/deploy.sh production    custom domains from the templates (app.remotessd.com, mcp.remotessd.com)
#
# Safe to run again: existing resources are looked up by name and reused, migrations apply only once,
# Stripe objects are updated in place, and release files of a version that is already published are kept.
#
# Settings (environment). Secret values are passed to Wrangler in a temporary file and never printed.
#   ADMIN_KEY            required: admin endpoints and /__stats (x-admin-key)
#   STRIPE_SECRET_KEY    optional: paid plans. Staging takes only sk_test_/rk_test_, production only *_live_.
#   STRIPE_WEBHOOK_SECRET optional: the webhook signing secret, if you have it. Without it, a webhook endpoint
#                        is created (or, when one exists but the Worker has no secret, replaced).
#   TEST_KEY             staging only: x-test-key returns sign-in links in the answer instead of emailing them
#   TURNSTILE_SECRET     secret of the Turnstile widget whose sitekey is TURNSTILE_SITEKEY in the templates;
#                        new addresses must pass it. Production: keeps the Worker's existing secret when unset.
#                        Staging: defaults to Cloudflare's always-pass test pair (no real widget on workers.dev).
#   LOG_SALT             salt of the email hashes in logs and deletion records (docs/operations.md). Unset: a
#                        random one is created on the first deploy and kept afterwards.
#   COPY_BUCKET          optional: a second R2 bucket that gets a copy of file contents (docs/operations.md)
#   ALERT_EMAIL          where operator alerts go (docs/operations.md); unset keeps them in the logs only
#   RELEASE_VERSION      mount version to build and publish (e.g. 0.1.0); unset skips the release step
#   RELEASE_SIGNING_KEY  with RELEASE_VERSION: the release signing key, as the one-line base64 body of its
#                        PEM or the path of the PEM file (see release/sign.mjs). Its public half must be
#                        release/release-key.pub, which install.sh, the CLI and the desktop app check
#                        SHA256SUMS and update feeds against; production refuses RELEASE_PUBLIC_KEY.
#   GO                   Go toolchain for the release build (default: go)
#   APP_URL, MCP_URL     override the public URLs (staging: derived from the account's workers.dev subdomain)
#   DRIVE_CAP, MAX_ACCOUNTS   staging request caps (defaults 50000 requests per drive, 20 accounts)
#   SKIP_WEB=1, SKIP_STRIPE=1, SKIP_RELEASE=1, SKIP_SMOKE=1   skip a step
# Needs: node 20+, npm, curl, and Wrangler logged in (npx wrangler login) or CLOUDFLARE_API_TOKEN set.
set -euo pipefail
ENVNAME=${1:-}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
W=${WRANGLER:-npx wrangler}
say() { printf '\n== %s\n' "$*"; }
die() { printf 'deploy: %s\n' "$*" >&2; exit 1; }
# Runs a command quietly and shows the lines that matter; on failure shows everything and stops.
quiet() { local log; log=$(mktemp); if "$@" >"$log" 2>&1; then grep -E "$PATTERN" "$log" || true; rm -f "$log"; else cat "$log" >&2; rm -f "$log"; die "failed: $*"; fi; }
PATTERN="✅|Migrations|No migrations|applied|Uploaded|Deployed|https://|Current Version|WARN"

case $ENVNAME in
  production)
    APP_NAME=remotessd-drive; MCP_NAME=remotessd-mcp; BUCKET=remotessd-chunks; RBUCKET=remotessd-releases; DB=remotessd-db; KV=remotessd-mcp-oauth
    APP_URL=${APP_URL:-https://app.remotessd.com}; MCP_URL=${MCP_URL:-https://mcp.remotessd.com}
    CUSTOM=true; RL_IDS=null
    [ -z "${TEST_KEY:-}" ] || die "TEST_KEY must not be set for production"
    [ -z "${STRIPE_SECRET_KEY:-}" ] || [[ $STRIPE_SECRET_KEY =~ ^(sk|rk)_live_ ]] || die "production needs a live Stripe key"
    ;;
  staging)
    APP_NAME=remotessd-staging-app; MCP_NAME=remotessd-staging-mcp; BUCKET=remotessd-staging-chunks; RBUCKET=remotessd-staging-releases
    DB=remotessd-staging-db
    KV=remotessd-staging-mcp-oauth; CUSTOM=false; RL_IDS='[7321, 7322, 7323]'
    # Cloudflare's Turnstile test pair: always passes, shows nothing. A real widget can't list workers.dev hosts.
    TURNSTILE_SITEKEY=${TURNSTILE_SITEKEY:-1x00000000000000000000BB}; TURNSTILE_SECRET=${TURNSTILE_SECRET:-1x0000000000000000000000000000000AA}
    [ -z "${STRIPE_SECRET_KEY:-}" ] || [[ $STRIPE_SECRET_KEY =~ ^(sk|rk)_test_ ]] || die "staging takes Stripe test (sandbox) keys only"
    ;;
  *) die "usage: scripts/deploy.sh staging|production" ;;
esac
[ -n "${ADMIN_KEY:-}" ] || die "set ADMIN_KEY"
if [ -n "${RELEASE_VERSION:-}" ] && [ "${SKIP_RELEASE:-}" != 1 ]; then
  [ -n "${RELEASE_SIGNING_KEY:-}" ] || die "RELEASE_VERSION needs RELEASE_SIGNING_KEY (the key, or a readable key file)"
fi
if [ "$ENVNAME" = production ]; then
  [ -z "${RELEASE_PUBLIC_KEY:-}" ] || die "RELEASE_PUBLIC_KEY must not be set for production"
  export RELEASE_PRODUCTION=1
fi
command -v node >/dev/null || die "needs node"
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
umask 077
# json <expr>: evaluates expr with v = the JSON on stdin; prints nothing when stdin is empty or not JSON.
json() { node -e "let v; try { v = JSON.parse(require('fs').readFileSync(0, 'utf8')); } catch { process.exit(0); } process.stdout.write(String(eval(process.argv[1]) ?? ''))" "$1"; }

say "dependencies"
$W --version >/dev/null 2>&1 || die "wrangler not available"
(cd "$ROOT" && npm ci --silent >/dev/null)
(cd "$ROOT/mcp" && npm ci --silent >/dev/null)

say "account"
ACCOUNT=${CLOUDFLARE_ACCOUNT_ID:-$($W whoami --json 2>/dev/null | json 'v.accounts.length === 1 ? v.accounts[0].id : ""')}
[ -n "$ACCOUNT" ] || die "set CLOUDFLARE_ACCOUNT_ID (several accounts, or not logged in)"
export CLOUDFLARE_ACCOUNT_ID=$ACCOUNT
if [ -z "${APP_URL:-}" ] || [ -z "${MCP_URL:-}" ]; then
  TOKEN=${CLOUDFLARE_API_TOKEN:-$($W auth token --json 2>/dev/null | json 'v.token')}
  SUB=$(curl -fsS -H "Authorization: Bearer $TOKEN" "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/workers/subdomain" | json 'v.result.subdomain')
  unset TOKEN
  [ -n "$SUB" ] || die "no workers.dev subdomain on this account; set APP_URL and MCP_URL"
  APP_URL=${APP_URL:-https://$APP_NAME.$SUB.workers.dev}; MCP_URL=${MCP_URL:-https://$MCP_NAME.$SUB.workers.dev}
fi
APP_URL=${APP_URL%/}; MCP_URL=${MCP_URL%/}
echo "app $APP_URL"; echo "mcp $MCP_URL"

say "resources"
BUCKETS=$($W r2 bucket list 2>/dev/null || true)
for b in "$BUCKET" "$RBUCKET" ${COPY_BUCKET:-}; do
  if grep -qE "^name:\s+$b\$" <<<"$BUCKETS"; then echo "r2 $b exists"; else $W r2 bucket create "$b" >/dev/null; echo "r2 $b created"; fi
done
DB_ID=$($W d1 list --json 2>/dev/null | json "(v.find(d => d.name === '$DB') || {}).uuid")
if [ -z "$DB_ID" ]; then
  $W d1 create "$DB" >/dev/null
  DB_ID=$($W d1 list --json 2>/dev/null | json "(v.find(d => d.name === '$DB') || {}).uuid")
  echo "d1 $DB created"
else echo "d1 $DB exists"; fi
[ -n "$DB_ID" ] || die "could not create or find D1 database $DB"
KV_ID=$($W kv namespace list 2>/dev/null | json "(v.find(n => n.title === '$KV') || {}).id")
if [ -z "$KV_ID" ]; then
  $W kv namespace create "$KV" >/dev/null
  KV_ID=$($W kv namespace list 2>/dev/null | json "(v.find(n => n.title === '$KV') || {}).id")
  echo "kv $KV created"
else echo "kv $KV exists"; fi
[ -n "$KV_ID" ] || die "could not create or find KV namespace $KV"

say "config"
APP_CFG=$ROOT/worker/wrangler.$ENVNAME.generated.json
MCP_CFG=$ROOT/mcp/wrangler.$ENVNAME.generated.json
cat > "$OUT/settings.json" <<EOF
{ "env": "$ENVNAME", "appName": "$APP_NAME", "mcpName": "$MCP_NAME", "bucket": "$BUCKET", "releasesBucket": "$RBUCKET", "copyBucket": "${COPY_BUCKET:-}",
  "db": "$DB", "dbId": "$DB_ID",
  "kvId": "$KV_ID", "appUrl": "$APP_URL", "mcpUrl": "$MCP_URL", "customDomains": $CUSTOM, "rateLimitIds": $RL_IDS,
  "driveCap": $([ "$ENVNAME" = staging ] && echo "${DRIVE_CAP:-50000}" || echo null),
  "maxAccounts": $([ "$ENVNAME" = staging ] && echo "${MAX_ACCOUNTS:-20}" || echo null),
  "newEmailHourly": null, "newEmailPerIpHourly": $([ "$ENVNAME" = staging ] && echo "${NEW_EMAIL_PER_IP_HOURLY:-50}" || echo null), "turnstileSiteKey": $(TURNSTILE_SITEKEY=${TURNSTILE_SITEKEY:-} node -p 'JSON.stringify(process.env.TURNSTILE_SITEKEY || "")'), "alertEmail": $(node -p 'JSON.stringify(process.env.ALERT_EMAIL || "")') }
EOF
node "$ROOT/scripts/wrangler-config.mjs" app "$ROOT/worker/wrangler.jsonc" "$APP_CFG" "$OUT/settings.json"
node "$ROOT/scripts/wrangler-config.mjs" mcp "$ROOT/mcp/wrangler.jsonc" "$MCP_CFG" "$OUT/settings.json"
echo "wrote ${APP_CFG#$ROOT/} and ${MCP_CFG#$ROOT/}"

say "d1 migrations"
(cd "$ROOT/worker" && quiet $W d1 migrations apply "$DB" --remote -y -c "$APP_CFG")

if [ "${SKIP_WEB:-}" != 1 ]; then
  say "web app"
  (cd "$ROOT/web" && npm ci --silent >/dev/null && npm run build --silent >/dev/null)
  echo "built web/dist ($(node -p "require('$ROOT/web/dist/build.json').build"))"
fi
[ -f "$ROOT/web/dist/index.html" ] || die "web/dist is missing; build the web app"

# Secrets go to Wrangler in a file readable only by this user, removed on exit.
SECRETS=$($W secret list --name "$APP_NAME" --format json 2>/dev/null || true)
has_secret() { json "v.some(s => s.name === '$1') ? 'yes' : ''" <<<"$SECRETS" | grep -q yes; }
# A new salt would change every email hash in logs and deletion records, so an existing one is kept.
if [ -z "${LOG_SALT:-}" ] && ! has_secret LOG_SALT; then LOG_SALT=$(node -p 'require("crypto").randomBytes(32).toString("hex")'); fi
WEBHOOK_SECRET=${STRIPE_WEBHOOK_SECRET:-}
if [ -n "${STRIPE_SECRET_KEY:-}" ] && [ "${SKIP_STRIPE:-}" != 1 ]; then
  say "stripe ($( [[ $STRIPE_SECRET_KEY =~ _live_ ]] && echo LIVE || echo sandbox))"
  HOOK=$APP_URL/api/billing/webhook
  if [ -z "$WEBHOOK_SECRET" ] && has_secret STRIPE_WEBHOOK_SECRET; then
    KEEP_HOOK_SECRET=1
  fi
  if [ -z "$WEBHOOK_SECRET" ] && [ -z "${KEEP_HOOK_SECRET:-}" ]; then
    # No secret to keep: replace any endpoint for this URL, so Stripe hands out a new signing secret.
    node "$ROOT/worker/billing/stripe-setup.mjs" --delete-webhook "$HOOK" >/dev/null 2>&1 || true
  fi
  node "$ROOT/worker/billing/stripe-setup.mjs" --return-url "$APP_URL/billing" --webhook "$HOOK" > "$OUT/stripe.json"
  json 'v.products.map(p => `${p.plan}: ${p.price} (${p.lookup_key}, ${p.amount})`).join("\n")' < "$OUT/stripe.json"; echo
  echo "portal $(json 'v.portal.id' < "$OUT/stripe.json"); webhook $(json 'v.webhook.id + (v.webhook.created ? " created" : " kept")' < "$OUT/stripe.json")"
  [ -n "$WEBHOOK_SECRET" ] || WEBHOOK_SECRET=$(json 'v.webhook.secret || ""' < "$OUT/stripe.json")
fi
WEBHOOK_SECRET=$WEBHOOK_SECRET LOG_SALT=${LOG_SALT:-} TURNSTILE_SECRET=${TURNSTILE_SECRET:-} node -e '
  const e = process.env, s = { ADMIN_KEY: e.ADMIN_KEY };
  for (const k of ["TEST_KEY", "STRIPE_SECRET_KEY", "LOG_SALT", "TURNSTILE_SECRET"]) if (e[k]) s[k] = e[k];
  if (e.WEBHOOK_SECRET) s.STRIPE_WEBHOOK_SECRET = e.WEBHOOK_SECRET;
  require("fs").writeFileSync(process.argv[1], JSON.stringify(s), { mode: 0o600 });
  console.log("secrets: " + Object.keys(s).join(", "));' "$OUT/secrets.json"

say "deploy $APP_NAME"
(cd "$ROOT/worker" && quiet $W deploy -c "$APP_CFG" --secrets-file "$OUT/secrets.json")
say "deploy $MCP_NAME"
(cd "$ROOT/mcp" && quiet $W deploy -c "$MCP_CFG")
rm -f "$OUT/secrets.json"

if [ -n "${RELEASE_VERSION:-}" ] && [ "${SKIP_RELEASE:-}" != 1 ]; then
  say "release $RELEASE_VERSION"
  if [ "$(curl -fsS "$APP_URL/releases/mount/latest" 2>/dev/null)" = "$RELEASE_VERSION" ] &&
     curl -fsS -o /dev/null "$APP_URL/releases/mount/$RELEASE_VERSION/SHA256SUMS" 2>/dev/null &&
     curl -fsS -o /dev/null "$APP_URL/releases/mount/$RELEASE_VERSION/SHA256SUMS.sig" 2>/dev/null &&
     curl -fsS -o /dev/null "$APP_URL/releases/mount/latest.sig" 2>/dev/null &&
     curl -fsS "$APP_URL/install.sh" 2>/dev/null | cmp -s - <(sed "s#https://app.remotessd.com/releases#$APP_URL/releases#g" "$ROOT/release/install.sh"); then
    echo "mount $RELEASE_VERSION and install.sh already published"
  else
    RELEASE_SIGNING_KEY=$RELEASE_SIGNING_KEY "$ROOT/release/build.sh" "$RELEASE_VERSION" "$OUT/releases" | sed 's|  .*/| |'
    WRANGLER="$W" "$ROOT/release/publish.sh" "$OUT/releases" "$RBUCKET"
  fi
fi

if [ "${SKIP_SMOKE:-}" != 1 ]; then
  say "smoke test"
  APP_URL=$APP_URL MCP_URL=$MCP_URL RELEASE_VERSION=${RELEASE_VERSION:-} BILLING=$([ -n "${STRIPE_SECRET_KEY:-}" ] && echo 1 || echo 0) \
    "$ROOT/scripts/smoke.sh"
fi
say "done: $APP_URL  $MCP_URL/mcp"
