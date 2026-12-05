# Configuration

Settings for each part of remoteSSD: Worker variables and secrets, and the environment variables the clients read.

## Drive Worker (`worker/`)

| Name | Kind | Meaning |
| --- | --- | --- |
| `ADMIN_KEY` | secret | Key for `/api/admin/*` and `/__stats`. |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | secret | Enable paid plans ([billing.md](billing.md)). Without them billing answers 503. |
| `E2EE_SERVER_SEED` | secret | 32 random bytes, base64url. The server key that seals each drive key, so the Worker can serve clients that don't encrypt. Keep an offline copy: Cloudflare can't read a secret back. Without it, new drives start unencrypted ([e2ee.md](e2ee.md)). |
| `GOOGLE_CLIENT_ID` | var | OAuth client for Sign in with Google; with `GOOGLE_CLIENT_SECRET` (secret). Unset hides the button. |
| `GITHUB_CLIENT_ID` | var | OAuth app for Sign in with GitHub; with `GITHUB_CLIENT_SECRET` (secret). Unset hides the button. |
| `NIGHTMAIL_API_KEY` | secret | Key for `EMAIL_MODE=nightmail` (`NIGHTMAIL_URL` overrides the API address). |
| `EMAIL_FALLBACK` | var | A second email mode, used when the first send fails. |
| `EMAIL_RELAY_URL` | var | For `EMAIL_MODE=relay`: where to post messages, signed with `FORWARD_SECRET` (secret). |
| `NEW_OAUTH_PER_IP_HOURLY` | var | Most new accounts from Google or GitHub sign-in per network an hour. |
| `LOG_SALT` | secret | Salt for the email hashes in logs ([operations.md](operations.md)). |
| `ALERT_EMAIL`, `ALERT_*` | var | Where operator alerts go, and their thresholds ([operations.md](operations.md)). |
| `TEST_KEY` | secret, tests only | With `x-test-key`, sign-in and join requests return the link instead of emailing it. Ignored, with an error in the Worker log, when `ENV` is `production`. |
| `ENV` | var | `production` marks a production deployment (set in `wrangler.jsonc`): `TEST_KEY` is then ignored even if the secret exists. Leave it out of test deployments. |
| `KEY` | secret, dev only | Shared key accepted as `x-key` when `DEV=1`. |
| `DEV` | var | `1` turns on dev mode. Leave unset in production. |
| `EMAIL_MODE` | var | `cloudflare` (send with the `EMAIL` binding), `nightmail`, `relay` or `log` (write to the Worker log). |
| `EMAIL_FROM` | var | Sender, e.g. `remoteSSD <signin@example.com>`. |
| `PUBLIC_URL` | var | Public address of the app and API (used in `join.txt`); defaults to the request origin. |
| `LINK_BASE` | var | Page the emailed sign-in link opens; defaults to `<origin>/signin`. |
| `MCP_URL` | var | MCP endpoint shown in the app and in `join.txt`. |
| `SIGNIN_ORIGINS` | var | Comma-separated MCP server origins whose sign-in page an emailed link may open. |
| `BILLING_RETURN_URL` | var | Where Stripe sends people back; defaults to `/api/billing/done`. |
| `MANAGED_PAYMENTS` | var | `on` lets Stripe act as merchant of record (production: `on`; `scripts/deploy.sh` sets `off` for staging). Anything else turns it off on Checkout sessions. |
| `DRIVE_CAP` | var, tests only | Safety valve for test deployments: each drive serves at most this many requests in its lifetime, then answers HTTP 429. Unset (the production default) means no lifetime cap; plan limits are the only limits. |
| `MAX_ACCOUNTS` | var | Most accounts that can be created; `0` or unset means no limit. |
| `DRIVES` | var | Comma-separated drive names reachable with the dev `KEY` (dev mode). |
| `RELEASES_PREFIX` | var | Key prefix of release files in the `RELEASES` bucket, served at `/releases/*` and `/install.sh` (default `releases/`). |
| `KEY_KEEP_MS` | var, tests only | How long a revoked or expired key's row is kept (and listed) before it is deleted (default 1 day). |
| `VERSION_RETENTION_MS` | var, tests only | How long file history is kept after a version is replaced (default 30 days). |
| `CHUNK_GRACE_MS`, `CHUNK_SWEEP_MS`, `CLEANUP_EVERY_MS` | var, tests only | Cleanup timing: an unused chunk's minimum age before it is marked for deletion (default 1 day), the wait between marking and deleting it from R2 (10 minutes), and how often the cleanup alarm runs (6 hours). |

Bindings: `DRIVE` (Durable Object), `CHUNKS` (R2), `RELEASES` (R2, optional: release files), `DB` (D1), `ASSETS` (web app), `EMAIL` (send_email).

## MCP server (`mcp/`)

| Name | Meaning |
| --- | --- |
| `PUBLIC_URL` | The server's public origin; OAuth tokens are bound to it. Defaults to the request origin. |
| `DEFAULT_DRIVE` | Drive used when the URL names none (`-` = the key's own drive). |
| `OAUTH_KV` | KV namespace for OAuth grants, tokens and client registrations. |
| `DRIVE` | Service binding to the drive Worker. |

## Clients

| Name | Used by | Meaning |
| --- | --- | --- |
| `REMOTESSD_URL`, `REMOTESSD_DRIVE`, `REMOTESSD_KEY` | CLI, Python SDK | Drive service, drive name (`-` = the key's drive) and key. Override the CLI's saved login. |
| `REMOTESSD_CONFIG_DIR` | CLI | Where `login` saves its settings (default `~/.config/remotessd`). |
| `DRIVE_URL`, `DRIVE_KEY` | mount | Drive service and key for `remotessd-mount`. |
| `DRIVE`, `MOUNTPOINT`, `CACHE_DIR`, `MOUNT_BIN`, `MOUNT_LOG` | `mount/mount.sh` | Drive name, mount point, cache directory, binary and log file. |
| `REMOTESSD_RELEASES` | install.sh, CLI `mount`, desktop app | Release base URL (default `https://app.remotessd.com/releases`). |
| `REMOTESSD_INSTALL_DIR`, `REMOTESSD_VERSION` | install.sh, CLI `mount` | Where to install `remotessd-mount` and which version. |
| `REMOTESSD_NO_CLI` | install.sh | `1` skips the `npm install -g remotessd` step (same as `--no-cli`). |
| `REMOTESSD_MOUNT_BIN` | CLI `mount`, desktop app | Use this `remotessd-mount` binary. |
| `REMOTESSD_APP_ORIGIN`, `REMOTESSD_MOUNT_DIR` | desktop app | The one origin its window shows (default `https://app.remotessd.com`) and the mount folder (default `~/remoteSSD`). |

Keys and secrets belong in `wrangler secret put`, your shell environment or a git-ignored `.env`; never in
config files.

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
