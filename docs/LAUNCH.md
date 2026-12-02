# Production launch checklist

The production stack is two Workers and their storage, all deployed by `scripts/deploy.sh`:

| Piece | Production name | Address |
| --- | --- | --- |
| App Worker (web app, account API, drives, server-side clone, `/releases`, `/install.sh`, `/join.txt`) | `remotessd-drive` | `https://app.remotessd.com` |
| MCP Worker (MCP over HTTP, OAuth) | `remotessd-mcp` | `https://mcp.remotessd.com/mcp` |
| D1 database (accounts, sign-in links, billing, agent sign-ups) | `remotessd-db` | |
| R2 bucket (file chunks, release files under `releases/`) | `remotessd-chunks` | |
| KV namespace (OAuth grants and tokens) | `remotessd-mcp-oauth` | |
| Rate limits (`AUTH_RL`, `EMAIL_RL`) | namespace ids 7301, 7302 | |

`scripts/deploy.sh staging` deploys the same code and the same config under `remotessd-staging-*`
names on workers.dev, with request caps on and Stripe in test mode. Run it, and the end-to-end checks
below, against staging before every production deploy. The two environments share nothing but the
Cloudflare account and the Email Sending domain.

Steps marked **(owner)** need someone with access to the Cloudflare dashboard, the Stripe account or
the Apple developer account. Everything else is a command.

## 0. Before launch day

1. **(owner)** Email Sending is enabled for the sending domain, and the sender address in
   `do-proto/wrangler.jsonc` (`EMAIL_FROM`, `send_email.allowed_sender_addresses`) is on it:

       npx wrangler email sending list remotessd.com

2. Staging is green: deploy it and run the rehearsal (section 10) with test-mode Stripe keys.

       set -a; . ./staging.env; set +a      # ADMIN_KEY, TEST_KEY, STRIPE_SECRET_KEY=sk_test_...
       RELEASE_VERSION=0.1.0 RELEASE_SIGNING_KEY=release-signing.key scripts/deploy.sh staging

3. Release files exist for the version you will publish: `release/build.sh` needs Go (the version in
   `mount/go.mod`); the macOS DMG is built and notarized on a Mac (section 6).
4. The production release signing key exists and its public half is built into the clients
   ("Launch step: the production signing key" in [DESKTOP.md](DESKTOP.md)). The deploy signs
   `SHA256SUMS` with the key file named by `RELEASE_SIGNING_KEY`; install.sh and the CLI refuse
   unsigned releases.

## 1. Stripe account settings (owner)

In the live Stripe account:

1. **Managed Payments.** Decide whether Stripe acts as merchant of record. The Worker turns Managed
   Payments off on its Checkout sessions unless the Worker var `MANAGED_PAYMENTS` is `on`. To use it,
   add `"MANAGED_PAYMENTS": "on"` to `vars` in `do-proto/wrangler.jsonc` before step 3, and do the
   live purchase in step 9. Products already carry the SaaS tax codes it needs.
2. **Failed payments.** Settings, Billing, Subscriptions and emails: set the retry schedule, choose
   "cancel the subscription" when retries fail, and turn on the failed-payment emails.
3. **Business details and branding** on Checkout and the customer portal (name, icon, support email,
   terms and privacy URLs).
4. Create a restricted key (`rk_live_...`) with the permissions listed in [BILLING.md](BILLING.md),
   or use the secret key. Keep it out of files and shell history.

## 2. Production secrets

Prepare them in a shell that keeps no history. Nothing here is written to disk by the deploy script;
it passes secrets to Wrangler in a temporary file readable only by you and removes it.

    set +o history
    export ADMIN_KEY=$(openssl rand -hex 32)       # store it in your password manager
    read -rs STRIPE_SECRET_KEY && export STRIPE_SECRET_KEY   # sk_live_... or rk_live_...
    export ALERT_EMAIL=ops@example.com             # where operator alerts go (docs/OPERATIONS.md)

`LOG_SALT` (the salt of email hashes in logs and deletion records) is created by the first deploy and
kept on later ones. Set it yourself only to carry one over from another deployment.

Never set `TEST_KEY` or `DEV` in production; the script refuses `TEST_KEY` there, and a test-mode
Stripe key.

## 3. Deploy production

    RELEASE_VERSION=0.1.0 RELEASE_SIGNING_KEY=/path/to/release-signing.key scripts/deploy.sh production

This creates or finds the D1 database, the R2 buckets (`remotessd-chunks`, and `remotessd-releases` for
release files only) and KV namespace; applies D1 migrations (including
`0004_ops.sql`, the operator tables); creates the
Stripe products, prices, portal configuration and webhook endpoint (and stores the webhook's signing
secret on the Worker); builds the web app; deploys both Workers with their custom domains, the app
Worker with `src/ops.js` as its entry (health check, metrics, account admin) and the alert cron every
10 minutes; builds the mount binaries, signs their `SHA256SUMS` and publishes them and `install.sh` to the releases
bucket; and smoke-tests both
addresses, including `/__health` and the admin metrics.

The custom domains (`app.remotessd.com`, `mcp.remotessd.com`) are created by the deploy itself, as
Workers custom domains: Cloudflare adds the DNS records and certificates. **(owner)** If a DNS record
already exists for either name, delete it first, or the deploy stops with a conflict. A new
certificate can take a few minutes; until then the smoke test may fail on TLS. Run it again with:

    APP_URL=https://app.remotessd.com MCP_URL=https://mcp.remotessd.com RELEASE_VERSION=0.1.0 BILLING=1 scripts/smoke.sh

Running the deploy again is safe. If the webhook endpoint exists but its signing secret is lost,
the script replaces the endpoint so Stripe issues a new secret.

### Operations (see [OPERATIONS.md](OPERATIONS.md))

1. Check health and metrics:

       curl -fsS https://app.remotessd.com/__health
       curl -fsS -H "x-admin-key: $ADMIN_KEY" "https://app.remotessd.com/api/admin/metrics?hours=1" | head -c 300

2. Check the alert rules, then test delivery to `ALERT_EMAIL` once: deploy with a threshold that is
   sure to fire, send, and deploy again without it (OPERATIONS.md, "Alerts").

       curl -fsS -X POST -H "x-admin-key: $ADMIN_KEY" -H 'content-type: application/json' -d '{"send":false}' \
         https://app.remotessd.com/api/admin/alerts/check

3. **(owner)** Turn on the Cloudflare usage-based billing notifications and an external uptime monitor
   on `/__health` (OPERATIONS.md, "Cloudflare dashboard notifications to turn on").
4. Deploy the status page: set `TARGETS` in `status/wrangler.jsonc`, then `cd status && npx wrangler deploy`.
5. Backups: check the chunk bucket has no expiring lifecycle rule, and schedule the daily D1 export:

       (cd do-proto && ops/r2-lifecycle-check.sh remotessd-chunks)
       (cd do-proto && BACKUP_BUCKET=remotessd-backups ops/d1-backup.sh remotessd-db)

6. Put the deletion promise in the privacy policy (OPERATIONS.md, "What is kept, and for how long").
   People delete their own account under Account in the web app (or `DELETE /api/account`).

## 4. WAF rate-limiting rule (owner)

Requests blocked in front of the Worker are not billed. In the Cloudflare dashboard, zone
remotessd.com, Security, WAF, Rate limiting rules, create:

- **Name:** remotessd app flood
- **If incoming requests match:** `(http.host in {"app.remotessd.com" "mcp.remotessd.com"} and (starts_with(http.request.uri.path, "/d/") or starts_with(http.request.uri.path, "/api/") or starts_with(http.request.uri.path, "/mcp")))`
- **With the same characteristics:** IP
- **When rate exceeds:** 600 requests per 10 seconds
- **Then:** Block, for 10 seconds

The Free plan allows one such rule with a 10-second period, which is why both hosts share it. Then
check that normal use still passes: `scripts/smoke.sh` as in step 3.

## 5. Turnstile (owner, when sign-up spam appears)

Sign-in and agent sign-up emails are already limited per network (`EMAIL_RL`), per address (5 a day)
and for new addresses over the whole deployment (`NEW_EMAIL_HOURLY`). If spam gets past those, add
Turnstile: create a widget for `app.remotessd.com` in the dashboard (Turnstile, Add widget, managed
mode), put the site key in the web app's sign-in form, store the secret with
`npx wrangler secret put TURNSTILE_SECRET -c do-proto/wrangler.production.generated.json`, and verify
the token in `/api/auth/request`. `/api/join` is called by agents, not browsers, so it keeps relying on
the email limits.

## 6. Publish the macOS app (owner, on a Mac)

Build, sign and notarize as described in [DESKTOP.md](DESKTOP.md), then add the files to a release
folder and publish them to the production bucket:

    cd desktop && npm ci && sh scripts/prepare-mount-mac.sh && npm run dist:mac
    # notarize and staple the DMG, update its entry in dist/latest-mac.yml (DESKTOP.md, Notarization)
    mkdir -p ../dist/releases/desktop/mac
    cp dist/*.dmg dist/*.zip dist/latest-mac.yml ../dist/releases/desktop/mac/
    cd .. && release/publish.sh dist/releases remotessd-chunks

`publish.sh` uploads versioned files first and the `latest` pointers last. Check:

    curl -fsSI https://app.remotessd.com/releases/desktop/mac/latest-mac.yml
    spctl -a -t open --context context:primary-signature -v remoteSSD-<version>-universal.dmg   # on a Mac, after download

## 7. Publish the CLI and the Python SDK

The CLI and the SDK in this repository are newer than what the package registries may hold (file
history, server-side clone and `remotessd mount` came after 0.1.0). `install.sh`, `join.txt` and the
docs tell people to run `npm install -g remotessd` and `pip install remotessd`, so publish first:

    npm view remotessd version; grep '"version"' cli/package.json        # registry vs repository
    (cd cli && npm publish --access public)
    (cd python && python3 -m pip install -q build twine && python3 -m build && python3 -m twine upload dist/*)

Check from a clean shell:

    npx -y remotessd@latest help | grep -q 'mount' && echo cli ok
    python3 -m venv /tmp/v && /tmp/v/bin/pip install -q remotessd && /tmp/v/bin/python -c 'import remotessd; print(remotessd.__version__)'

## 8. Website

The marketing site is deployed from its own repository. Before deploying it:

1. Render `join.txt` with the production addresses and publish it on the site as `/join.txt`:

       sh do-proto/render-join-txt.sh > join.txt
       grep -c 'https://app.remotessd.com' join.txt

2. Point the site's links at `https://app.remotessd.com` (sign in, pricing checkout),
   `https://mcp.remotessd.com/mcp` (connector URL), `https://app.remotessd.com/install.sh` (Linux) and
   the DMG URL from step 6.
3. Deploy the site and open each of those links from it.

## 9. Live checks

1. Sign up at `https://app.remotessd.com` with a real address; the email arrives from the sending
   domain and the link signs you in.
2. Create a key, then from a Linux machine:

       curl -fsSL https://app.remotessd.com/install.sh | sh && remotessd-mount -version
       REMOTESSD_URL=https://app.remotessd.com REMOTESSD_KEY=rssd_... npx -y remotessd ls /

3. Add the MCP connector `https://mcp.remotessd.com/mcp` in an MCP client and sign in by email.
4. Buy Personal with a real card from the Billing page, check the plan changes within a minute,
   open the portal, cancel, and refund the charge in the Stripe dashboard.
5. Watch the Workers' logs for errors for the first hour:

       npx wrangler tail remotessd-drive --format pretty --status error

## Rollback

- **Worker code:** list versions and roll back to the previous one. D1, R2, KV and Durable Object data
  are untouched. A Durable Object class migration (new `migrations` tag) can't be rolled back this way,
  so ship those in a release of their own.

      npx wrangler deployments list --name remotessd-drive
      npx wrangler rollback <version-id> --name remotessd-drive
      npx wrangler rollback <version-id> --name remotessd-mcp

- **D1 migrations** only add tables and columns, so older code runs on a newer schema. To restore data,
  use Time Travel:

      npx wrangler d1 time-travel info remotessd-db --timestamp <unix-time-before-the-change>
      npx wrangler d1 time-travel restore remotessd-db --bookmark <bookmark>

- **A bad mount release:** point `latest` back at the previous version:

      printf '0.1.0\n' > latest && npx wrangler r2 object put remotessd-chunks/releases/mount/latest --file latest --remote

- **A bad desktop release:** upload the previous `latest-mac.yml` (and `latest-linux.yml`) to
  `releases/desktop/...` the same way.
- **Billing:** to stop new purchases without a deploy, disable the webhook endpoint and the prices'
  lookup keys in the Stripe dashboard; existing subscriptions keep their plan. Removing the
  `STRIPE_SECRET_KEY` secret makes checkout and portal answer 503 ("billing isn't set up").
- **Custom domains:** removing a domain from the Worker (dashboard, Workers, Settings, Domains)
  takes the service offline at that address; the website and data are unaffected.

## 10. Rehearsal on staging

What to check on staging before each launch-day deploy (all with test-mode Stripe; `TEST_KEY` returns
sign-in links in the API answer instead of emailing them):

| Check | How |
| --- | --- |
| Deploy and smoke test | `scripts/deploy.sh staging` (ends with `scripts/smoke.sh`) |
| Web sign-up, files, versions, undelete, clone, keys, usage | `cd web && APP=$APP TEST_KEY=$TEST_KEY node test/e2e.mjs` |
| Agent sign-up from `join.txt` | `cd web && BASE=$APP TEST_KEY=$TEST_KEY node test/join-e2e.mjs`, and once by hand: follow `$APP/join.txt` as an agent would, adding `-H "x-test-key: $TEST_KEY"` to the `/api/join` call to get the link |
| CLI from npm | `REMOTESSD_URL=$APP REMOTESSD_KEY=rssd_... npx -y remotessd ls /` |
| Python SDK from PyPI | `pip install remotessd`, then `REMOTESSD_URL=$APP REMOTESSD_KEY=rssd_... python -c 'import remotessd; print(remotessd.Drive().list("/"))'` |
| MCP with OAuth | `cd mcp && MCP_URL=$MCP DRIVE_URL=$APP TEST_KEY=$TEST_KEY TEST_EMAIL=oauth-<date>@example.com node test/oauth-test.mjs` |
| Server-side clone | `cd do-proto && DRIVE_URL=$APP DRIVE_KEY=rssd_... node test-clone.mjs` |
| install.sh | `curl -fsSL $APP/install.sh \| REMOTESSD_INSTALL_DIR=$(mktemp -d) sh` (a deployment's install.sh installs from that deployment) |
| Checkout, webhook and portal | `cd do-proto && BASE=$APP TEST_KEY=$TEST_KEY EMAIL=buyer-<date>@example.com STRIPE_SECRET_KEY=sk_test_... STRIPE_PUB_KEY=pk_test_... node test-checkout.mjs` |
| Real email | one `POST $APP/api/auth/request` without the test key, to an inbox you read |
| Operator features (health, metrics, alerts, suspend, admin delete, self-service delete) | `cd do-proto && BASE=$APP ADMIN_KEY=$ADMIN_KEY TEST_KEY=$TEST_KEY node test-operations.mjs` |
| Account deletion in the web app | `cd web && APP=$APP TEST_KEY=$TEST_KEY ONLY=delete node test/e2e.mjs` |
| Deleting a paying account cancels and deletes its Stripe customer | `test-checkout.mjs` as above, with `SELF_DELETE=1` |
| Request meter | `curl -H "x-admin-key: $ADMIN_KEY" $APP/__stats` |

Each address gets at most 5 sign-in links an hour, so use a fresh test address for each run.
