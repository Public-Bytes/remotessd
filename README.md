<p align="center">
  <img src="web/public/icon.svg" alt="remoteSSD icon" width="88" height="88">
</p>

<h1 align="center">remoteSSD</h1>

<p align="center">
  <strong>A shared drive for people and AI agents.</strong><br>
  One set of files as a local folder, a web app, a CLI, a Python SDK, an MCP server and plain HTTPS.
</p>

<p align="center">
  <a href="https://remotessd.com"><strong>remotessd.com</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="docs/API.md">HTTP API</a> ·
  <a href="#source-map">Source map</a> ·
  <a href="CHANGELOG.md">Release notes</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

remoteSSD is a shared drive built on Cloudflare Workers, Durable Objects, R2 and D1. The same files are
reachable from a mounted folder on Linux and macOS, a web app, a CLI, a Python SDK, an MCP server and
plain HTTPS. Versioned safe writes let several people and agents edit the same files without losing
each other's changes.

The hosted service runs at [remotessd.com](https://remotessd.com) (`app.remotessd.com` for the app and API,
`mcp.remotessd.com` for MCP). This repository contains the service, every client, and everything needed
to run it in your own Cloudflare account.

remoteSSD is open source under the Apache License 2.0. See [License](#license).

## Highlights

- **A real folder.** `remotessd-mount` shows the drive as a folder (FUSE on Linux, a local NFS server on
  macOS) with an on-disk cache and a write-back journal, so `git`, `npm` and editors work at local speed.
- **Safe concurrent edits.** Every file has a version, and writes can be conditional on it. Two saves of
  one text file that change different lines are merged; otherwise the last save wins and the other stays
  in history.
- **30 days of history.** List, read and restore any earlier version of a file, or undelete it.
- **Live change feed.** Every client hears about every change over a WebSocket and drops exactly what changed.
- **Built for agents.** Agent keys can be limited to one folder, made read-only and set to expire. Agents
  can sign a person up by following [`join.txt`](https://remotessd.com/join.txt), and connect over MCP.
- **Server-side Git clone.** The drive clones a repository on Cloudflare's side; the files and a real
  `.git` folder appear at once.

## Quick start

With the hosted service and a key from the [web app](https://app.remotessd.com):

```sh
npm install -g remotessd                       # CLI, Node 20+
remotessd login --key rssd_...
remotessd ls /
remotessd mount                                # Linux: the drive as ~/remoteSSD
```

```sh
pip install remotessd                          # Python SDK
```

MCP clients connect to `https://mcp.remotessd.com/mcp` and sign in with OAuth. The desktop app for Linux
and macOS is described in [docs/DESKTOP.md](docs/DESKTOP.md).

## How it works

```mermaid
flowchart LR
    M[Mounted folder] --> W
    D[Desktop app] --> W
    B[Web app] --> W
    C[CLI and Python SDK] --> W
    P[MCP server] -->|service binding| W
    W[Drive Worker] --> O[(Drive Durable Object<br>SQLite file tree)]
    W --> A[(D1<br>accounts, keys, usage)]
    O --> R[(R2<br>content chunks)]
```

- **One Durable Object per drive** holds the file tree in SQLite. Small files live in the SQLite row itself.
  Larger files are split by content-defined chunking (FastCDC, about 1 MB per chunk) into immutable chunks in
  R2, keyed by their SHA-256. An edit in the middle of a big file only uploads the chunks that changed.
- **Every file has a version.** Writes can be conditional on it (`ifVersion`), which gives clients a
  compare-and-swap for safe concurrent edits.
- **History for 30 days.** Every version of every file is kept for 30 days after it is replaced or
  deleted, and any client can list a file's versions, read one, restore it or undelete a file. Two saves
  of one text file through the mounted folder are merged when they change different lines; otherwise
  the last save wins and the other stays in history. A Durable Object alarm deletes expired history and
  the R2 chunks nothing uses any more.
- **A WebSocket change feed** per drive tells clients about every change, so they can cache aggressively and
  drop exactly what changed.
- **Accounts** (sign-in by email link, session and agent keys, plans, usage) live in D1 and in each drive's
  Durable Object. Agent keys can be limited to one folder, made read-only and set to expire.

See [docs/API.md](docs/API.md) for the storage model and every operation, and [docs/MOUNT.md](docs/MOUNT.md)
for what the mounted folder guarantees.

## Source map

| Area | Start here |
| --- | --- |
| Drive Worker and Durable Object | [`worker/src/drive.js`](worker/src/drive.js) is the drive (file tree, chunks, history, change feed); [`worker/src/app.js`](worker/src/app.js) adds accounts, keys, metering, billing and agent sign-up, and serves the web app; [`worker/src/ops.js`](worker/src/ops.js) is the Worker entry and adds the health check, operator metrics, alerts and account admin. D1 migrations are in [`worker/migrations-accounts/`](worker/migrations-accounts/); backup and bucket checks in [`worker/ops/`](worker/ops/); tests in [`worker/test/`](worker/test/). |
| Mount | [`mount/`](mount/): `remotessd-mount` in Go, with the on-disk cache, write-back journal and the same chunking as the Worker (`cdc.go`). [`mount/test/`](mount/test/README.md) has the integration suite and benchmarks. |
| CLI | [`cli/remotessd.mjs`](cli/remotessd.mjs): a dependency-free Node CLI. See [`cli/README.md`](cli/README.md). |
| Python SDK | [`python/remotessd/`](python/remotessd/). See [`python/README.md`](python/README.md). |
| MCP server | [`mcp/src/`](mcp/src/): a separate Worker (Streamable HTTP, OAuth 2.1) that reaches the drive through a service binding. |
| Web app | [`web/src/`](web/src/): React + Vite; `npm run build` writes `web/dist`, which the drive Worker serves. |
| Desktop app | [`desktop/src/`](desktop/src/): Electron for Linux and macOS, with the mount, a tray or menu-bar item and updates. |
| Status page | [`status/`](status/): a Worker of its own that probes each deployment's `/__health`. See [`docs/OPERATIONS.md`](docs/OPERATIONS.md). |
| Releases | [`release/`](release/): reproducible `remotessd-mount` builds, the installer (`install.sh`) and upload to R2. |

## Requirements

- Node.js 22 (the CLI itself needs 20+; `watch` needs 22)
- Go 1.24+ and FUSE 3 (`fusermount3`) for the mount, on Linux
- Python 3.10+ for the SDK
- A Cloudflare account with Workers Paid (Durable Objects with SQLite), R2 and D1, and
  [wrangler](https://developers.cloudflare.com/workers/wrangler/) (`npx wrangler login`)

## Build and test locally

[CI](.github/workflows/ci.yml) runs the checks that need no deployment on every push and pull request.

```sh
# Worker syntax check and the merge unit test
for f in worker/src/*.js mcp/src/*.js cli/remotessd.mjs; do node --check "$f"; done
node worker/test/test-merge.mjs

# Web app
(cd web && npm ci && npm run build)          # output in web/dist, served by the drive Worker

# Desktop app (Linux): run it, or package an AppImage and .deb (see docs/DESKTOP.md)
(cd desktop && npm ci && npm run check && REMOTESSD_MOUNT_BIN=../mount/remotessd-mount npm start)

# MCP server dependencies
(cd mcp && npm ci)

# FUSE mount
(cd mount && go vet ./... && go test ./... && go build -o remotessd-mount .)

# CLI
node cli/remotessd.mjs --help

# Python SDK and its offline tests
pip install -e python pytest && pytest -q python/tests/test_offline.py
```

The other tests run against a deployed drive (see below) and are configured with environment variables;
`.env.example` lists them.

| Test | Needs |
| --- | --- |
| `cli/test/cli-test.sh`, `cli/test/concurrent-append.sh` | `REMOTESSD_URL`, `REMOTESSD_KEY` |
| `pytest -q python/tests/test_sdk.py` | `REMOTESSD_URL`, `REMOTESSD_KEY` |
| `node mcp/test/mcp-test.mjs` | `MCP_URL`, `REMOTESSD_URL`, `REMOTESSD_KEY` |
| `node mcp/test/oauth-test.mjs` | `MCP_URL`, `DRIVE_URL`, `DRIVE_WORKER` (a dev-mode drive) |
| `node worker/test/test-accounts.mjs` | `BASE`, `TAIL`, `ADMIN_KEY`, `DRIVE_KEY` (dev mode) |
| `node worker/test/test-ops.mjs` | `BASE`, `TEST_KEY` |
| `node worker/test/test-versions.mjs` | `BASE`, `TEST_KEY`; for the cleanup part also `DEV_KEY` and `RETENTION_MS`, with a short `VERSION_RETENTION_MS` on the deployment; for the history packing parts a short `OFFLOAD_DELAY_MS` and `PACK_WAIT_MS` (and a small `HOT_BYTES` for the dedupe-across-packers part) |
| `node worker/test/test-metering.mjs` | `BASE`, `DRIVE_KEY` (dev `KEY`), `ADMIN_KEY`, `TEST_KEY` |
| `node worker/test/test-capacity.mjs` | `BASE`, `DRIVE_KEY` (dev `KEY`), with a small `HOT_BYTES` and `OFFLOAD_DELAY_MS` on the deployment |
| `node worker/test/test-clone.mjs` | `DRIVE_URL`, `DRIVE_KEY`; optionally `REPO` |
| `node worker/test/test-billing.mjs` | `BASE`, `TAIL`, `ADMIN_KEY` and Stripe sandbox keys (dev mode) |
| `node web/test/e2e.mjs`, `node web/test/join-e2e.mjs` | `APP` or `BASE`, `TEST_KEY` (and Playwright) |
| `xvfb-run -a node desktop/test/e2e.mjs` | `APP`, `TEST_KEY` (dev mode), Playwright from `web/`, FUSE |
| `mount/test/*` (crash, journal damage, network loss, git, SQLite, atomic saves, big files, pjdfstest, benchmarks; see `mount/test/README.md`) | `DRIVE_URL`, `DRIVE_KEY`, `DRIVE`, and two mount points `MOUNT_A`/`MOUNT_B` |

Each test file's header describes its variables in detail.

## Deploy to your own Cloudflare account

`scripts/deploy.sh staging|production` does everything below in one idempotent run: it creates or finds
the D1 database, R2 buckets (chunks, and release files in a bucket of their own) and KV namespace,
applies migrations, sets secrets from environment variables, sets up Stripe, builds and deploys both
Workers, signs and publishes the Linux release files and smoke-tests the result. `staging` deploys to `workers.dev` under `remotessd-staging-*` names with request caps on.
The header of the script lists its settings; [docs/LAUNCH.md](docs/LAUNCH.md) is the production checklist.

```sh
export ADMIN_KEY=$(openssl rand -hex 32) TEST_KEY=$(openssl rand -hex 32)   # keep both
STRIPE_SECRET_KEY=sk_test_... RELEASE_VERSION=0.1.0 RELEASE_SIGNING_KEY=release-signing.key scripts/deploy.sh staging
```

The manual steps follow. There are two wrangler configs per Worker:

- `wrangler.jsonc`: production template (custom domains, real email, no dev shortcuts).
- `wrangler.dev.jsonc`: a dev/test deployment on `workers.dev` with `DEV=1`: sign-in links go to the Worker
  log, a shared `KEY` secret works as `x-key`, and a tiny plan exists for limit tests. Never use dev mode in
  production.

Resource IDs in both are placeholders (`<your D1 database id>`, `<your KV namespace id>`); fill them in with
the output of the create commands below. Replace the `remotessd.com` hostnames with your own domain.

### 1. Drive Worker (`worker/`)

```sh
cd worker
npx wrangler r2 bucket create remotessd-chunks
npx wrangler d1 create remotessd-db                       # copy database_id into wrangler.jsonc
npx wrangler d1 migrations apply remotessd-db --remote
npx wrangler secret put ADMIN_KEY                         # admin endpoints and /__stats
(cd ../web && npm ci && npm run build)
npx wrangler deploy
```

Sign-in emails use [Cloudflare Email Sending](https://developers.cloudflare.com/email-routing/) with the
`send_email` binding; enable it for your sending domain and set `EMAIL_FROM`. Paid plans are optional; see
[docs/BILLING.md](docs/BILLING.md) for the Stripe setup.

### 2. MCP server (`mcp/`)

```sh
cd mcp && npm ci
npx wrangler kv namespace create remotessd-mcp-oauth      # copy the id into wrangler.jsonc
npx wrangler deploy
```

The MCP Worker must be in the same account as the drive Worker (service binding `DRIVE`), and the drive's
`SIGNIN_ORIGINS` must list the MCP server's origin.

### 3. Mount

On Linux, `curl -fsSL https://remotessd.com/install.sh | sh` installs a released binary and
`remotessd mount` mounts the drive with the CLI's saved login (see [docs/DESKTOP.md](docs/DESKTOP.md)).
To build and run it yourself:

```sh
cd mount && go build -o remotessd-mount .
DRIVE_URL=https://app.example.com DRIVE_KEY=rssd_... DRIVE=- MOUNTPOINT=$HOME/remotessd ./mount.sh up
./mount.sh down
```

Run `./remotessd-mount -h` for all flags (cache size, write-back, read-ahead, stats endpoint).

For a test deployment, use the same steps with `-c wrangler.dev.jsonc` and the resource names in that file,
and set its `KEY` and `TEST_KEY` secrets too.

## Configuration

### Drive Worker (`worker/`)

| Name | Kind | Meaning |
| --- | --- | --- |
| `ADMIN_KEY` | secret | Key for `/api/admin/*` and `/__stats`. |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | secret | Enable paid plans (docs/BILLING.md). Without them billing answers 503. |
| `LOG_SALT` | secret | Salt for the email hashes in logs (docs/OPERATIONS.md). |
| `ALERT_EMAIL`, `ALERT_*` | var | Where operator alerts go, and their thresholds (docs/OPERATIONS.md). |
| `TEST_KEY` | secret, tests only | With `x-test-key`, sign-in and join requests return the link instead of emailing it. Ignored, with an error in the Worker log, when `ENV` is `production`. |
| `ENV` | var | `production` marks a production deployment (set in `wrangler.jsonc`): `TEST_KEY` is then ignored even if the secret exists. Leave it out of test deployments. |
| `KEY` | secret, dev only | Shared key accepted as `x-key` when `DEV=1`. |
| `DEV` | var | `1` turns on dev mode. Leave unset in production. |
| `EMAIL_MODE` | var | `cloudflare` (send with the `EMAIL` binding) or `log` (write to the Worker log). |
| `EMAIL_FROM` | var | Sender, e.g. `remoteSSD <signin@example.com>`. |
| `PUBLIC_URL` | var | Public address of the app and API (used in `join.txt`); defaults to the request origin. |
| `LINK_BASE` | var | Page the emailed sign-in link opens; defaults to `<origin>/signin`. |
| `MCP_URL` | var | MCP endpoint shown in the app and in `join.txt`. |
| `SIGNIN_ORIGINS` | var | Comma-separated MCP server origins whose sign-in page an emailed link may open. |
| `BILLING_RETURN_URL` | var | Where Stripe sends people back; defaults to `/api/billing/done`. |
| `MANAGED_PAYMENTS` | var | `on` lets Stripe act as merchant of record. |
| `DRIVE_CAP` | var, tests only | Safety valve for test deployments: each drive serves at most this many requests in its lifetime, then answers HTTP 429. Unset (the production default) means no lifetime cap; plan limits are the only limits. |
| `MAX_ACCOUNTS` | var | Most accounts that can be created; `0` or unset means no limit. |
| `DRIVES` | var | Comma-separated drive names reachable with the dev `KEY` (dev mode). |
| `RELEASES_PREFIX` | var | Key prefix of release files in the `RELEASES` bucket, served at `/releases/*` and `/install.sh` (default `releases/`). |
| `VERSION_RETENTION_MS` | var, tests only | How long file history is kept after a version is replaced (default 30 days). |
| `CHUNK_GRACE_MS`, `CHUNK_SWEEP_MS`, `CLEANUP_EVERY_MS` | var, tests only | Cleanup timing: an unused chunk's minimum age before it is marked for deletion (default 1 day), the wait between marking and deleting it from R2 (10 minutes), and how often the cleanup alarm runs (6 hours). |

Bindings: `DRIVE` (Durable Object), `CHUNKS` (R2), `RELEASES` (R2, optional: release files), `DB` (D1), `ASSETS` (web app), `EMAIL` (send_email).

### MCP server (`mcp/`)

| Name | Meaning |
| --- | --- |
| `PUBLIC_URL` | The server's public origin; OAuth tokens are bound to it. Defaults to the request origin. |
| `DEFAULT_DRIVE` | Drive used when the URL names none (`-` = the key's own drive). |
| `OAUTH_KV` | KV namespace for OAuth grants, tokens and client registrations. |
| `DRIVE` | Service binding to the drive Worker. |

### Clients

| Name | Used by | Meaning |
| --- | --- | --- |
| `REMOTESSD_URL`, `REMOTESSD_DRIVE`, `REMOTESSD_KEY` | CLI, Python SDK | Drive service, drive name (`-` = the key's drive) and key. Override the CLI's saved login. |
| `REMOTESSD_CONFIG_DIR` | CLI | Where `login` saves its settings (default `~/.config/remotessd`). |
| `DRIVE_URL`, `DRIVE_KEY` | mount | Drive service and key for `remotessd-mount`. |
| `DRIVE`, `MOUNTPOINT`, `CACHE_DIR`, `MOUNT_BIN`, `MOUNT_LOG` | `mount/mount.sh` | Drive name, mount point, cache directory, binary and log file. |
| `REMOTESSD_RELEASES` | install.sh, CLI `mount`, desktop app | Release base URL (default `https://app.remotessd.com/releases`). |
| `REMOTESSD_INSTALL_DIR`, `REMOTESSD_VERSION` | install.sh, CLI `mount` | Where to install `remotessd-mount` and which version. |
| `REMOTESSD_MOUNT_BIN` | CLI `mount`, desktop app | Use this `remotessd-mount` binary. |
| `REMOTESSD_APP_ORIGIN`, `REMOTESSD_MOUNT_DIR` | desktop app | The one origin its window shows (default `https://app.remotessd.com`) and the mount folder (default `~/remoteSSD`). |

Keys and secrets belong in `wrangler secret put`, your shell environment or a git-ignored `.env`; never in
config files.

## Documentation

- [HTTP API](docs/API.md): every operation, safe writes, history, the storage model, clone, the change feed, MCP, CLI and SDK.
- [The mounted folder](docs/MOUNT.md): when a change is safe, when others see it, lock files, options and macOS.
- [Releases and the desktop app](docs/DESKTOP.md): the release host, `install.sh`, the desktop app, macOS signing and notarization.
- [Benchmarks](docs/BENCHMARKS.md): the Linux mount on everyday developer work, and how to repeat the runs.
- [Billing](docs/BILLING.md): plans, what counts as an operation, and the Stripe setup.

## License

Apache License 2.0. You may use, modify and sell it; keep the [NOTICE](NOTICE) file, which credits remoteSSD by Public Bytes.
The remoteSSD name and logo are not licensed for use by other products. See [LICENSE](LICENSE).
