#!/usr/bin/env bash
# Read-only checks of a deployed remoteSSD environment. Creates no accounts and sends no email.
#   APP_URL=https://app.example.com MCP_URL=https://mcp.example.com ADMIN_KEY=... scripts/smoke.sh
# Optional: RELEASE_VERSION (expected mount version), BILLING=1 (Stripe must be configured).
set -uo pipefail
APP=${APP_URL:?set APP_URL}; MCP=${MCP_URL:?set MCP_URL}
APP=${APP%/}; MCP=${MCP%/}
fails=0
check() { # name, command...
  local name=$1; shift
  if out=$("$@" 2>&1); then echo "ok   $name"; else echo "FAIL $name: ${out:0:300}"; fails=$((fails + 1)); fi
}
has() { grep -q -- "$1" <<<"$2" || { echo "missing \"$1\" in: ${2:0:200}"; return 1; }; }
# A Worker deployed seconds ago may not answer everywhere yet, so failed fetches are retried briefly.
get() { curl -fsS --max-time 20 --retry 3 --retry-delay 3 --retry-all-errors "$@"; }
# curl reads the admin key from stdin, so the key is never in a process's arguments.
admin() { printf 'header = "x-admin-key: %s"\n' "$ADMIN_KEY" | curl -fsS --max-time "$1" -K - "$2"; } # seconds, url

check "health" has '{"ok":true}' "$(get "$APP/__health" || true)"
check "web app page" has 'id="root"' "$(get "$APP/" || true)"
cfg=$(get "$APP/api/config" || true)
check "api config" has "\"apiUrl\":\"$APP\"" "$cfg"
check "api config mcp url" has "\"mcpUrl\":\"$MCP/mcp\"" "$cfg"
[ "${BILLING:-0}" = 1 ] && check "billing on" has '"billing":true' "$cfg"
check "api version" has '"build":"' "$(get "$APP/api/version" || true)"
check "join.txt" has "API base URL: $APP" "$(get "$APP/join.txt" || true)"
check "install.sh" has "remotessd-mount" "$(get "$APP/install.sh" || true)"
if [ -n "${RELEASE_VERSION:-}" ]; then
  check "mount latest" has "$RELEASE_VERSION" "$(get "$APP/releases/mount/latest" || true)"
  check "mount SHA256SUMS" has "remotessd-mount-linux-amd64" "$(get "$APP/releases/mount/$RELEASE_VERSION/SHA256SUMS" || true)"
  check "mount latest.sig" has "=" "$(get "$APP/releases/mount/latest.sig" || true)"
  check "mount SHA256SUMS.sig" has "=" "$(get "$APP/releases/mount/$RELEASE_VERSION/SHA256SUMS.sig" || true)"
fi
check "drive needs a key" has '"errno":"EAUTH"' "$(curl -sS --max-time 20 "$APP/d/-/stat?path=/" || true)"
check "drive answers are inert" has "sandbox" "$(curl -sS --max-time 20 -D - -o /dev/null "$APP/d/-/stat?path=/" || true)"
check "admin API needs the key" has "401" "$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' "$APP/api/admin/metrics" || true)"
if [ -n "${ADMIN_KEY:-}" ]; then
  check "request meter" has '"workerRequests":' "$(admin 60 "$APP/__stats" || true)"
  check "operator metrics" has '"totals":' "$(admin 30 "$APP/api/admin/metrics?hours=1" || true)"
fi
check "mcp oauth metadata" has '"authorization_endpoint"' "$(get "$MCP/.well-known/oauth-authorization-server" || true)"
check "mcp asks for auth" has "401" "$(curl -sS --max-time 20 --retry 3 --retry-delay 3 --retry-all-errors -o /dev/null -w '%{http_code}' -X POST "$MCP/mcp" -H 'content-type: application/json' -d '{}' || true)"
[ "$fails" = 0 ] && echo "smoke test passed" || { echo "smoke test: $fails failed"; exit 1; }
