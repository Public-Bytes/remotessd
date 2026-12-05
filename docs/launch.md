# Production launch checklist

The production stack is two Workers and their storage, deployed by `scripts/deploy.sh`, plus the status page and the uptime monitor, each deployed from its own folder:

| Piece | Production name | Address |
| --- | --- | --- |
| App Worker (web app, account API, drives, server-side clone, `/releases`, `/install.sh`, `/join.txt`) | `remotessd-drive` | `https://app.remotessd.com` |
| MCP Worker (MCP over HTTP, OAuth) | `remotessd-mcp` | `https://mcp.remotessd.com/mcp` |
| Status page Worker (`status/`) | `remotessd-status` | `https://status.remotessd.com` |
| Uptime monitor Worker (`uptime/`, cron every 2 minutes, emails `ALERT_EMAIL`) | `remotessd-uptime` | none (cron only) |
| D1 database (accounts, sign-in links, billing, agent sign-ups) | `remotessd-db` | |
| R2 bucket (file chunks) | `remotessd-chunks` | |
| R2 bucket (release files under `releases/`, bound as `RELEASES` and served at `/releases/` and `/install.sh`) | `remotessd-releases` | |
| KV namespace (OAuth grants and tokens) | `remotessd-mcp-oauth` | |
| Rate limits (`AUTH_RL`, `EMAIL_RL`, `AUTH_IP_RL`) | namespace ids 7301, 7302, 7303 | |
| Turnstile widget (sign-up check for new addresses) | `remotessd-signin` | sitekey in `TURNSTILE_SITEKEY` |

`scripts/deploy.sh staging` deploys the same code and the same config under `remotessd-staging-*`
names on workers.dev (releases in `remotessd-staging-releases`), with request caps on, Stripe in test
mode and Managed Payments off. Run it, and the end-to-end checks
below, against staging before every production deploy. The two environments share nothing but the
Cloudflare account and the Email Sending domain.

Steps marked **(owner)** need someone with access to the Cloudflare dashboard, the Stripe account or
the Apple developer account. Everything else is a command, run from the repository root.

The commands below use two settings. Set them once per shell:

    export RELEASE_VERSION=0.2.4     # the mount version being published (CHANGELOG.md, release/build.sh)
    set -a; . ./.env; set +a          # RELEASE_SIGNING_KEY: the production key, never in the repository; see step 0.4

## 0. Before launch day

1. **(owner)** Email Sending is enabled for the sending domain, and the sender address in
   `worker/wrangler.jsonc` (`EMAIL_FROM`, `send_email.allowed_sender_addresses`) is on it:

       npx wrangler email sending list remotessd.com

2. Staging is green: deploy it and run the rehearsal (section 10) with test-mode Stripe keys.

       set -a; . ./staging.env; set +a      # ADMIN_KEY, TEST_KEY, STRIPE_SECRET_KEY=sk_test_...
       scripts/deploy.sh staging         # uses RELEASE_VERSION and RELEASE_SIGNING_KEY from above

3. Release files exist for the version you will publish: `release/build.sh` needs Go (the version in
   `mount/go.mod`); the Linux desktop app is built on Linux (section 6.2) and the macOS DMG is built and
   notarized on a Mac (section 6.1).
4. The production release signing key is in `.env` as `RELEASE_SIGNING_KEY` (the one-line base64 body
   of its PEM), its public half is `release/release-key.pub` and built into the clients, and an offline
   copy of it is kept apart from the deploying machine ("The production signing key" in
   [desktop.md](desktop.md)). `scripts/deploy.sh` and `release/build.sh` read `RELEASE_SIGNING_KEY` from
   the environment and sign `mount/latest` and `SHA256SUMS` with it; `release/sign.mjs` refuses any key
   whose public half isn't `release/release-key.pub`, and the production deploy refuses
   `RELEASE_PUBLIC_KEY`; install.sh, the CLI and the desktop
   app refuse unsigned releases, and `release/publish.sh` refuses to upload a folder that isn't fully
   signed. Keep each version's signed release folder (an archive is enough): rolling back is publishing
   it again.

## 1. Stripe account settings (owner)

In the live Stripe account:

1. **Managed Payments: decided, on.** Stripe acts as merchant of record and handles sales tax and VAT.
   `worker/wrangler.jsonc` sets `"MANAGED_PAYMENTS": "on"` for production; staging sets it `off`, because
   the sandbox can't complete a Managed Payments checkout without a browser. Turn Managed Payments on in
   the live Stripe account. The products already carry the SaaS tax codes it needs. Because staging can't
   test this path, the live purchase and refund in step 9.4 are required before launch.
2. **Failed payments.** Settings, Billing, Subscriptions and emails: set the retry schedule, choose
   "cancel the subscription" when retries fail, and turn on the failed-payment emails.
3. **Business details and branding** on Checkout and the customer portal (name, icon, support email,
   terms and privacy URLs).
4. Create a restricted key (`rk_live_...`) with the permissions listed in [billing.md](billing.md),
   or use the secret key. Keep it out of files and shell history.

## 2. Production secrets

Prepare them in a shell that keeps no history. Nothing here is written to disk by the deploy script;
it passes secrets to Wrangler in a temporary file readable only by you and removes it.

    set +o history
    export ADMIN_KEY=$(openssl rand -hex 32)       # store it in your password manager
    read -rs STRIPE_SECRET_KEY && export STRIPE_SECRET_KEY   # sk_live_... or rk_live_...
    export ALERT_EMAIL=ops@example.com             # where operator alerts go (docs/operations.md)

`LOG_SALT` (the salt of email hashes in logs and deletion records) is created by the first deploy and
kept on later ones. Set it yourself only to carry one over from another deployment.

Never set `TEST_KEY` or `DEV` in production; the script refuses `TEST_KEY` there, and a test-mode
Stripe key.

## 3. Deploy production

    scripts/deploy.sh production      # uses RELEASE_VERSION and RELEASE_SIGNING_KEY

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

    APP_URL=https://app.remotessd.com MCP_URL=https://mcp.remotessd.com BILLING=1 scripts/smoke.sh

Running the deploy again is safe. If the webhook endpoint exists but its signing secret is lost,
the script replaces the endpoint so Stripe issues a new secret.

### Operations (see [operations.md](operations.md))

1. Check health and metrics:

       curl -fsS https://app.remotessd.com/__health
       curl -fsS -H "x-admin-key: $ADMIN_KEY" "https://app.remotessd.com/api/admin/metrics?hours=1" | head -c 300

2. Check the alert rules, then test delivery to `ALERT_EMAIL` once: deploy with a threshold that is
   sure to fire, send, and deploy again without it (operations.md, "Alerts").

       curl -fsS -X POST -H "x-admin-key: $ADMIN_KEY" -H 'content-type: application/json' -d '{"send":false}' \
         https://app.remotessd.com/api/admin/alerts/check

3. Deploy the uptime monitor and set where its emails go (operations.md, "Uptime monitor"):

       (cd uptime && npx wrangler deploy && npx wrangler secret put ALERT_EMAIL)

   **(owner)** Turn on the Cloudflare usage-based billing notifications (operations.md, "Cloudflare
   dashboard notifications to turn on"); they need a login or token with Notifications access.
4. Deploy the status page: `cd status && npx wrangler deploy`. `TARGETS` in `status/wrangler.jsonc`
   probes `https://app.remotessd.com/__health`; change it there if the app lives elsewhere.
5. Backups: check the chunk bucket has no expiring lifecycle rule, and schedule the daily D1 export:

       (cd worker && ops/r2-lifecycle-check.sh remotessd-chunks)
       (cd worker && BACKUP_BUCKET=remotessd-backups ops/d1-backup.sh remotessd-db)

6. Put the deletion promise in the privacy policy (operations.md, "What is kept, and for how long").
   People delete their own account under Account in the web app (or `DELETE /api/account`).

## 4. WAF rate-limiting rule (owner)

Requests blocked in front of the Worker are not billed. In the Cloudflare dashboard, zone
remotessd.com, Security, WAF, Rate limiting rules, create:

- **Name:** remotessd api flood
- **If incoming requests match:** `(starts_with(http.request.uri.path, "/d/") or starts_with(http.request.uri.path, "/api/") or starts_with(http.request.uri.path, "/mcp"))`
- **With the same characteristics:** IP
- **When rate exceeds:** 10,000 requests per 10 seconds
- **Then:** Block, for 10 seconds

The Free plan allows one such rule, a 10-second period and a 10-second block, and only the URI path in
the expression (not the host), so the rule matches the API paths on every host of the zone; the website
has no pages under them. The limit is sized from the clients, which burst (operations.md, "Rate limiting
at the edge"): no real client comes near it. Then check that normal use still passes:

    curl -fsS https://app.remotessd.com/__health
    curl -s -o /dev/null -w '%{http_code}\n' https://mcp.remotessd.com/mcp     # 401: the MCP server answers
    APP_URL=https://app.remotessd.com MCP_URL=https://mcp.remotessd.com BILLING=1 scripts/smoke.sh

## 5. Sign-up limits and Turnstile

New addresses must pass Turnstile on the sign-in page (web app and MCP sign-in) and are capped per
network and per hour; people who already have an account are never held up by either (operations.md,
"Sign-up limits"). The widget `remotessd-signin` (managed mode; hostnames remotessd.com,
app.remotessd.com, mcp.remotessd.com) has its sitekey in `TURNSTILE_SITEKEY` in both Worker templates.
Its secret is set once on the app Worker, never committed:

    npx wrangler secret put TURNSTILE_SECRET -c worker/wrangler.production.generated.json

or by putting `TURNSTILE_SECRET` in the environment of `scripts/deploy.sh production`. Then check:

    curl -s https://app.remotessd.com/api/config        # "turnstileSiteKey": the widget's sitekey

Deploy the app Worker before the MCP Worker: the MCP binding uses the app Worker's `McpBinding`
entrypoint (`scripts/deploy.sh` does them in that order). Apply migration `0006_new_address_guard.sql`
before the app Worker (deploy.sh applies migrations first).

The whole account shares one Email Sending daily quota. Ask Cloudflare to raise it before launch traffic
needs it; when it runs out, sign-in answers 503 with "We can't send sign-in emails right now; please try
again later." instead of failing silently.

## 6. Publish the desktop apps

Release files go to the releases bucket, `remotessd-releases` (staging: `remotessd-staging-releases`),
never to the chunk bucket. Each platform's update feed (`latest-mac.yml`, `latest-linux.yml`,
`latest-linux-arm64.yml`) must be signed with `release/sign.mjs sign` before `release/publish.sh`, which
refuses a folder with an unsigned or wrongly signed feed. The desktop version is the `version` in
`desktop/package.json`:

    export DESKTOP_VERSION=$(node -p "require('./desktop/package.json').version")

### 6.1 macOS (owner, on a Mac)

Build, sign and notarize as described in [desktop.md](desktop.md), then sign the feed and publish:

    cd desktop && npm ci && sh scripts/prepare-mount-mac.sh "$RELEASE_VERSION" && npm run dist:mac
    # notarize and staple the DMG, update its entry in dist/latest-mac.yml (desktop.md, Notarization)
    mkdir -p ../dist/desktop-mac/desktop/mac
    cp dist/*.dmg dist/*.dmg.blockmap dist/*.zip dist/*.zip.blockmap dist/latest-mac.yml ../dist/desktop-mac/desktop/mac/
    cd ..
    node release/sign.mjs sign dist/desktop-mac        # writes desktop/mac/latest-mac.yml.sig
    release/publish.sh dist/desktop-mac remotessd-releases

The signing key doesn't have to be on the Mac: copy `dist/desktop-mac` to the machine that holds it and
run the last two commands there. Check:

    curl -fsS https://app.remotessd.com/releases/desktop/mac/latest-mac.yml
    curl -fsSI https://app.remotessd.com/releases/desktop/mac/remoteSSD-$DESKTOP_VERSION-universal.dmg | head -1
    spctl -a -t open --context context:primary-signature -v remoteSSD-$DESKTOP_VERSION-universal.dmg   # on a Mac, after download

### 6.2 Linux (AppImage and .deb, x64 and arm64)

On Linux (x64; electron-builder cross-builds arm64), with the mount binaries of the release from
step 3 (or `release/build.sh $RELEASE_VERSION`):

    (cd desktop && npm ci && sh scripts/prepare-mount.sh ../dist/releases && npm run dist:x64 && npm run dist:arm64)
    mkdir -p dist/desktop-linux/desktop/linux
    cp desktop/dist/*.AppImage desktop/dist/*.deb desktop/dist/latest-linux*.yml dist/desktop-linux/desktop/linux/
    node release/sign.mjs sign dist/desktop-linux      # latest-linux.yml.sig and latest-linux-arm64.yml.sig
    release/publish.sh dist/desktop-linux remotessd-releases

`prepare-mount.sh` takes the release folder that holds `mount/latest` and the binaries; with the
production release already published, download `mount/$RELEASE_VERSION/*` and `mount/latest` into a
folder and check it with `node release/sign.mjs verify <folder>` first. Linux builds are not code-signed;
the signed feed carries the sha512 of each file, which the updater checks. Check:

    for f in latest-linux.yml latest-linux-arm64.yml; do curl -fsS https://app.remotessd.com/releases/desktop/linux/$f | head -3; done
    curl -fsSI https://app.remotessd.com/releases/desktop/linux/remoteSSD-$DESKTOP_VERSION-x86_64.AppImage | head -1
    curl -fsSI https://app.remotessd.com/releases/desktop/linux/remoteSSD-$DESKTOP_VERSION-amd64.deb | head -1

### 6.3 Check the signatures as a client does

    node release/check-feeds.mjs https://app.remotessd.com/releases

It fetches each feed with its `.sig`, checks the signature with the key the clients carry, and downloads
every file the feeds name, comparing its sha512 and size with the feed. Do this before the website links
to the downloads.

## 7. Publish the CLI and the Python SDK (every release)

This is a step of every release, not only the first: `install.sh`, `join.txt` and the docs tell people
to run `npm install -g remotessd` and `pip install remotessd`, so a release isn't out until the
registries hold it. Publish a package whenever its folder changed since its last published version
(bump `version` in `cli/package.json` and `VERSION` in `cli/remotessd.mjs`, or the version in
`python/`, and add a CHANGELOG.md entry):

    npm view remotessd version; grep '"version"' cli/package.json        # registry vs repository
    (cd cli && npm publish --access public)
    (cd python && python3 -m pip install -q build twine && python3 -m build && python3 -m twine upload dist/*)

Check from a clean shell:

    npx -y remotessd@latest help | grep -q 'mount' && echo cli ok
    python3 -m venv /tmp/v && /tmp/v/bin/pip install -q remotessd && /tmp/v/bin/python -c 'import remotessd; print(remotessd.__version__)'

## 8. Website

The marketing site is deployed from its own repository. Before deploying it:

1. Render `join.txt` with the production addresses and publish it on the site as `/join.txt`:

       sh worker/render-join-txt.sh > join.txt
       grep -c 'https://app.remotessd.com' join.txt

2. Point the site's links at `https://app.remotessd.com` (sign in, pricing checkout),
   `https://mcp.remotessd.com/mcp` (connector URL) and the desktop downloads from step 6. The one public
   install URL is `https://remotessd.com/install.sh`: the site proxies it to
   `https://app.remotessd.com/install.sh`, so give that address everywhere.
3. Deploy the site and open each of those links from it.

## 9. Live checks

1. Sign up at `https://app.remotessd.com` with a real address; the email arrives from the sending
   domain and the link signs you in.
2. Create a key, then from a Linux machine:

       curl -fsSL https://remotessd.com/install.sh | sh && remotessd-mount -version
       REMOTESSD_URL=https://app.remotessd.com REMOTESSD_KEY=rssd_... npx -y remotessd ls /

3. Add the MCP connector `https://mcp.remotessd.com/mcp` in an MCP client and sign in by email.
4. **Required: live purchase and refund.** Buy Personal with a real card from the Billing page. This
   is the first end-to-end run of Managed Payments (staging can't run it), so don't announce the launch
   until it passes: the plan changes within a minute, the payment in the Stripe dashboard shows Managed
   Payments with tax handled, and the webhook shows successful deliveries. Then open the portal, cancel,
   and refund the charge in the Stripe dashboard ([billing.md](billing.md), step 7). If it fails, set
   `MANAGED_PAYMENTS` to `off` in `worker/wrangler.jsonc`, deploy, and buy again.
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

- **A bad mount or desktop release:** publish the previous version's signed release folder again (the
  one kept in step 0.4). Its versioned files are already there, and its `latest` pointer and feeds go up
  with their own signatures:

      release/publish.sh /path/to/previous/releases remotessd-releases

  Without the whole folder, upload the previous `latest` (or `latest-*.yml`) and its matching `.sig`,
  the `.sig` first. A pointer without its own signature, or with another's, is refused by every client:

      npx wrangler r2 object put remotessd-releases/releases/mount/latest.sig --file latest.sig --remote
      npx wrangler r2 object put remotessd-releases/releases/mount/latest --file latest --remote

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
| Server-side clone | `cd worker && DRIVE_URL=$APP DRIVE_KEY=rssd_... node test/test-clone.mjs` |
| install.sh | `curl -fsSL $APP/install.sh \| REMOTESSD_INSTALL_DIR=$(mktemp -d) sh` (a deployment's install.sh installs from that deployment) |
| Checkout, webhook and portal | `cd worker && BASE=$APP TEST_KEY=$TEST_KEY EMAIL=buyer-<date>@example.com STRIPE_SECRET_KEY=sk_test_... STRIPE_PUB_KEY=pk_test_... node test/test-checkout.mjs` |
| Real email | one `POST $APP/api/auth/request` without the test key, to an inbox you read |
| Operator features (health, metrics, alerts, suspend, admin delete, self-service delete) | `cd worker && BASE=$APP ADMIN_KEY=$ADMIN_KEY TEST_KEY=$TEST_KEY node test/test-operations.mjs` |
| Account deletion in the web app | `cd web && APP=$APP TEST_KEY=$TEST_KEY ONLY=delete node test/e2e.mjs` |
| Deleting a paying account cancels and deletes its Stripe customer | `test-checkout.mjs` as above, with `SELF_DELETE=1` |
| Request meter | `curl -H "x-admin-key: $ADMIN_KEY" $APP/__stats` |

Each address gets at most 5 sign-in links an hour, so use a fresh test address for each run.

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
