<p align="center">
  <img src="web/public/icon.svg" alt="remoteSSD icon" width="88" height="88">
</p>

<h1 align="center">remoteSSD</h1>

<p align="center">
  <strong>A shared drive for people and AI agents, with post-quantum encryption.</strong><br>
  One set of files as a local folder, a web app, a CLI, a Python SDK, an MCP server and plain HTTPS.
</p>

<p align="center">
  <a href="https://remotessd.com"><strong>remotessd.com</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="docs/api.md">HTTP API</a> ·
  <a href="#source-map">Source map</a> ·
  <a href="CHANGELOG.md">Release notes</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img src="docs/assets/downloads-to-agents.gif" alt="remoteSSD shares a file from Downloads with four AI agents" width="600">
</p>

---

remoteSSD is a shared drive for people and AI agents. The same files are
reachable from a mounted folder on Linux and macOS, a web app, a CLI, a Python SDK, an MCP server and
plain HTTPS. Versioned safe writes let several people and agents edit the same files without losing
each other's changes. Files are stored with post-quantum encryption: AES-256 for file contents, and
ML-KEM-768 with X25519 for every key exchange (NIST level 3). Search file names and UTF-8 text by keyword or regex directly on the drive. Results include the path and matching lines. [Search examples](https://remotessd.com/docs#server-side-search)

The hosted service runs at [remotessd.com](https://remotessd.com) (`app.remotessd.com` for the app and API,
`mcp.remotessd.com` for MCP). This repository contains the service, every client, and everything needed
to run it in your own Cloudflare account.

remoteSSD is open source under the Apache License 2.0. See [License](#license).

## Highlights

- **Post-quantum encryption.** File contents are encrypted with AES-256-GCM; file names, paths and content
  hashes are stored encrypted; each drive key is sealed with X-Wing (ML-KEM-768, NIST FIPS 203 level 3,
  combined with X25519). Every client works unchanged, and optional end-to-end mode keeps the key on your
  devices only. See [docs/e2ee.md](docs/e2ee.md).
- **A real folder.** `remotessd-mount` shows the drive as a folder (FUSE on Linux, a local NFS server on
  macOS) with an on-disk cache and a write-back journal, so `git`, `npm` and editors work at local speed.
- **Safe concurrent edits.** Every file has a version, and writes can be conditional on it. Two saves of
  one text file that change different lines are merged; otherwise the last save wins and the other stays
  in history.
- **30 days of history.** List, read and restore any earlier version of a file, or undelete it.
- **Live change feed.** Every client hears about every change over a WebSocket and drops exactly what changed.
- **Built for agents.** Agent keys can be limited to one folder, made read-only and set to expire. Agents
  connect over MCP with OAuth sign-in or an agent key, check their access with the `whoami` tool, and,
  with the person's go-ahead, sign them up through [`join.txt`](https://remotessd.com/join.txt).
- **Server-side Git clone.** The drive clones a repository on the server; the files and a real
  `.git` folder appear at once.
- **Teams.** Sign in by email code or link, Google or GitHub. On the Team plan the owner adds members by
  email, and agents can ask to add people for the owner to confirm.

## Quick start

With the hosted service and a key from **Agent keys** in the [web app](https://app.remotessd.com).
On Linux, one command installs the mount program and the CLI (the CLI needs Node 20+; without it the
script says how to get it):

```sh
curl -fsSL https://remotessd.com/install.sh | sh
remotessd login --key rssd_...
remotessd ls /
remotessd mount                                # the drive as ~/remoteSSD
remotessd mount --enable                       # and again at every login
```

Elsewhere, or for the CLI alone: `npm install -g remotessd` (Node 20+).

```sh
pip install remotessd                          # Python SDK
```

MCP clients connect to `https://mcp.remotessd.com/mcp` and sign in with OAuth or an agent key. Everything a
generic MCP client needs (transport, auth, a test call, error reasons, tested clients and troubleshooting)
is in [Connect a generic MCP client](docs/api.md#connect-a-generic-mcp-client), and for people handing it
to their agent at [remotessd.com/agents/connect](https://remotessd.com/agents/connect). The desktop app for Linux
and macOS is described in [docs/desktop.md](docs/desktop.md).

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
  R2, keyed by their SHA-256. The mount, the CLI, the Python SDK and the web app all cut files the same way, so
  an edit in the middle of a big file uploads only the chunks that changed, and a chunk stored by one client is
  never uploaded again by another.
- **Every file has a version.** Writes can be conditional on it (`ifVersion`), which gives clients a
  compare-and-swap for safe concurrent edits.
- **History for 30 days.** Every version of every file is kept for 30 days after it is replaced or
  deleted, and any client can list a file's versions, read one, restore it or undelete a file. Two saves
  of one text file through the mounted folder are merged when they change different lines; otherwise
  the last save wins and the other stays in history. A Durable Object alarm deletes expired history and
  the R2 chunks nothing uses any more.
- **A WebSocket change feed** per drive tells clients about every change, so they can cache aggressively and
  drop exactly what changed.
- **Accounts** (sign-in by email code or link, Google and GitHub, team members, session and agent keys,
  plans, usage) live in D1 and in each drive's
  Durable Object. Agent keys can be limited to one folder, made read-only and set to expire.

See [docs/api.md](docs/api.md) for the storage model and every operation, and [docs/mount.md](docs/mount.md)
for what the mounted folder guarantees.

## Source map

| Area | Start here |
| --- | --- |
| Drive Worker and Durable Object | [`worker/src/drive.js`](worker/src/drive.js) is the drive (file tree, chunks, history, change feed); [`worker/src/app.js`](worker/src/app.js) adds accounts, keys, metering, billing and agent sign-up, and serves the web app; [`worker/src/ops.js`](worker/src/ops.js) is the Worker entry and adds the health check, operator metrics, alerts and account admin. D1 migrations are in [`worker/migrations-accounts/`](worker/migrations-accounts/); backup and bucket checks in [`worker/ops/`](worker/ops/); tests in [`worker/test/`](worker/test/). |
| Mount | [`mount/`](mount/): `remotessd-mount` in Go, with the on-disk cache, write-back journal and the same chunking as the Worker (`cdc.go`). [`mount/test/`](mount/test/README.md) has the integration suite and benchmarks. |
| CLI | [`cli/remotessd.mjs`](cli/remotessd.mjs): a dependency-free Node CLI (chunker in `cli/cdc.mjs`). See [`cli/README.md`](cli/README.md). |
| Python SDK | [`python/remotessd/`](python/remotessd/). See [`python/README.md`](python/README.md). |
| MCP server | [`mcp/src/`](mcp/src/): a separate Worker (Streamable HTTP, OAuth 2.1) that reaches the drive through a service binding. |
| Web app | [`web/src/`](web/src/): React + Vite; `npm run build` writes `web/dist`, which the drive Worker serves. |
| Desktop app | [`desktop/src/`](desktop/src/): Electron for Linux and macOS, with the mount, a tray or menu-bar item and updates. |
| Status page | [`status/`](status/): a Worker of its own that probes each deployment's `/__health`. See [`docs/operations.md`](docs/operations.md). |
| Uptime monitor | [`uptime/`](uptime/): a cron Worker that checks the app, MCP server, website and status page every 2 minutes and emails when one goes down or comes back. See [`docs/operations.md`](docs/operations.md). |
| Releases | [`release/`](release/): reproducible `remotessd-mount` builds, the installer (`install.sh`) and upload to R2. |

## Requirements

- Node.js 22 (the CLI itself needs 20+; `watch` needs 22)
- Go 1.24+ and FUSE 3 (`fusermount3`) for the mount, on Linux
- Python 3.10+ for the SDK
- A Cloudflare account with Workers Paid (Durable Objects with SQLite), R2 and D1, and
  [wrangler](https://developers.cloudflare.com/workers/wrangler/) (`npx wrangler login`)

## Build and test locally

The root `package.json` holds the checks that need no deployment. It has no dependencies, and
[CI](.github/workflows/ci.yml) runs the same scripts on every push and pull request.

```sh
npm ci                 # install the drive search engine
npm run check          # syntax of every JavaScript and shell file
npm run test:offline   # Worker, desktop, CLI and release-signing tests, the Python SDK and the Go mount
npm run build:web      # type-check and build the web app (output in web/dist, served by the drive Worker)
```

`test:offline` runs `test:js`, `test:python` (needs `pip install -e python pytest`) and `test:mount`
(needs Go); each can also be run on its own. Building and running the other parts:

```sh
# Desktop app (Linux): run it, or package an AppImage and .deb (see docs/desktop.md)
(cd desktop && npm ci && npm run check && REMOTESSD_MOUNT_BIN=../mount/remotessd-mount npm start)

# MCP server dependencies
(cd mcp && npm ci)

# FUSE mount
(cd mount && go build -o remotessd-mount .)

# CLI
node cli/remotessd.mjs --help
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
| `node web/test/preview-e2e.mjs` | `APP`, `TEST_KEY` (and Playwright); `BROWSER=webkit`, `COMBO`, `ADMIN_KEY` optional |
| `xvfb-run -a node desktop/test/e2e.mjs` | `APP`, `TEST_KEY` (dev mode), Playwright from `web/`, FUSE |
| `mount/test/*` (crash, journal damage, network loss, git, SQLite, atomic saves, big files, pjdfstest, benchmarks; see `mount/test/README.md`) | `DRIVE_URL`, `DRIVE_KEY`, `DRIVE`, and two mount points `MOUNT_A`/`MOUNT_B` |

Each test file's header describes its variables in detail.

## Self-hosting

`scripts/deploy.sh staging|production` does everything below in one idempotent run: it creates or finds
the D1 database, R2 buckets (chunks, and release files in a bucket of their own) and KV namespace,
applies migrations, sets secrets from environment variables, sets up Stripe, builds and deploys both
Workers, signs and publishes the Linux release files and smoke-tests the result. `staging` deploys to `workers.dev` under `remotessd-staging-*` names with request caps on.
The header of the script lists its settings; [docs/launch.md](docs/launch.md) is the production checklist.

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
npx wrangler secret put E2EE_SERVER_SEED                  # 32 random bytes, base64url: the server key for encrypted drives
(cd ../web && npm ci && npm run build)
npx wrangler deploy
```

Sign-in emails use [Cloudflare Email Sending](https://developers.cloudflare.com/email-routing/) with the
`send_email` binding; enable it for your sending domain and set `EMAIL_FROM`. Paid plans are optional; see
[docs/billing.md](docs/billing.md) for the Stripe setup.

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
`remotessd mount` mounts the drive with the CLI's saved login (see [docs/desktop.md](docs/desktop.md)).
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

Every Worker variable, secret and binding, and the environment variables the clients read, are listed in
[docs/configuration.md](docs/configuration.md).

## Documentation

- [HTTP API](docs/api.md): every operation, safe writes, history, the storage model, clone, the change feed, MCP, CLI and SDK.
- [Encrypted drives](docs/e2ee.md): post-quantum encryption, keys, recovery kits, end-to-end mode and re-keying.
- [The mounted folder](docs/mount.md): when a change is safe, when others see it, lock files, options and macOS.
- [Releases and the desktop app](docs/desktop.md): the release host, `install.sh`, the desktop app, macOS signing and notarization.
- [Benchmarks](docs/benchmarks.md): the Linux mount on everyday developer work, and how to repeat the runs.
- [remoteSSD and FlashDrive compared](docs/benchmarks/2026-12/README.md): four head-to-head API benchmarks, each designed and run by a different AI agent.
- [Billing](docs/billing.md): plans, what counts as an operation, and the Stripe setup.
- [Configuration](docs/configuration.md): Worker variables, secrets and bindings, and client environment variables.
- [Operations](docs/operations.md): alerts, metrics, backups, restores and abuse handling for whoever runs a deployment.
- [Launch checklist](docs/launch.md): the steps to take a deployment to production.

## License

Apache License 2.0. You may use, modify and sell it; keep the [NOTICE](NOTICE) file, which credits remoteSSD by Public Bytes.
The remoteSSD name and logo are not licensed for use by other products. See [LICENSE](LICENSE).

---

A program of [Public Bytes](https://github.com/Public-Bytes).
