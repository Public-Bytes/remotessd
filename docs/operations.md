# Operating remoteSSD

This guide is for whoever runs a remoteSSD deployment. It covers how to tell when the service breaks, how to tell when costs climb, and how to recover. It assumes the deployment described in `worker/wrangler.jsonc`: one Worker with the web app, the API and the drives, one Durable Object per drive, file contents in R2 and accounts in D1.

All admin endpoints take the `ADMIN_KEY` secret in the `x-admin-key` header. In the examples, `$APP` is the deployment's URL (for example `https://app.example.com`) and `$ADMIN` is the admin key.

## Contents

1. [Health check](#health-check)
2. [Logs](#logs)
3. [Metrics](#metrics)
4. [Alerts](#alerts)
5. [Status page](#status-page)
6. [Uptime monitor](#uptime-monitor)
7. [Sign-up limits](#sign-up-limits)
8. [Rate limiting at the edge](#rate-limiting-at-the-edge)
9. [Backups](#backups)
10. [Runbook](#runbook)
11. [Secrets and configuration](#secrets-and-configuration)

## Health check

`GET /__health` needs no key and returns no data:

```
200 {"ok":true}     the Worker runs and D1 answers
503 {"ok":false}    D1 does not answer
```

Point any uptime monitor at it, once a minute or less often. Each check is one Worker request and one D1 query, a few cents a month. The uptime monitor and the status page (below) both probe it.

## Logs

The Worker writes one JSON object per line, with `level` (`info`, `warn` or `error`) and `event`:

| event | level | when |
|---|---|---|
| `server_error` | error | an answer with status 500 or more (`where`, `method`, `drive`, `ms`) |
| `uncaught` | error | an exception no handler caught |
| `refusal` | info | a 4xx answer (`status`, `errno`, `where`, `drive`); at most one a minute per drive and error, with `suppressed` counting the rest |
| `quota` | warn | `EQUOTA`, `ENOSPC` or `ELIMIT` (a plan limit was hit); rate-limited the same way |
| `stripe_webhook_failed` | error | the Stripe webhook answered with an error |
| `stripeEvent` | – | each Stripe event applied (from `src/billing.js`) |
| `clone_started`, `clone_failed` | info, warn | server-side clone jobs |
| `alarm_failed` | error | a drive's background alarm (history moves, cleanup) threw; the runtime retries it |
| `account_created`, `account_erased` | info | sign-ups and finished account deletions |
| `account_self_delete` | warn | a person deleted their own account (`DELETE /api/account`) |
| `admin_call` | warn | every call to an admin route (`/api/admin/*`, `/__stats`, `/_purge`): `path`, `method` and `status`, also when the key was wrong |
| `admin_action` | warn | every admin action on an account (an audit trail) |
| `email_sent`, `email_failed` | info, error | Cloudflare Email Sending results |
| `alert`, `alert_email_failed` | warn, error | alert rules that fired |
| `deletions_purged`, `purge_failed` | info, error | the retention purge removed deletion records (`n`), or failed |

What logs never contain: file contents, file paths and names, keys, tickets, sign-in tokens, query strings or email addresses. An email address is replaced by a salted hash (`e_` and 16 hex digits, salted with the `LOG_SALT` secret), so one person's events can be followed without the address. Free-text error messages are scrubbed of anything that looks like a key, a sign-in link or an address.

One exception is on purpose: with `EMAIL_MODE` set to `log` (test deployments only), the whole sign-in email, link included, goes to the log so tests can read it. Never use `log` in production.

### Where logs go

- **Workers Logs** (on by default in `wrangler.jsonc`: `"observability": { "enabled": true }`). Only the Workers' own logs are kept: invocation logs (`"logs": { "invocation_logs": false }`) are off for both Workers, because Cloudflare records each request's full URL in them, query string included, and a URL can carry a one-time ticket, a sign-in token or, from older clients, a key (`watch?key=`, `read?key=`). `"redact_query_string": true` is set as well, so query strings are also cut from anything else Cloudflare records (for example traces, if they are turned on); invocation logs stay off anyway, so no request URL is stored even if that setting is ever dropped, and they would add a log line for every request. The request counters and `server_error`/`refusal` events below cover what invocation logs showed. Search and filter in the dashboard under Workers & Pages → the Worker → Logs, for example `event = "server_error"`. Logs are kept for 7 days. The Workers Paid plan includes 20 million log lines a month, then $0.60 per million. If volume grows, lower `head_sampling_rate` (for example `0.1` keeps 10% of requests' logs).
- **Live tail:** `npx wrangler tail remotessd-drive --format json`, filtered with `jq 'select(.logs[].message[0] | contains("\"level\":\"error\""))'`.
- **Logpush** (optional, for longer retention or your own log store): Workers Trace Events can be pushed to R2, S3 or another destination. Turn on `"logpush": true` in `wrangler.jsonc`, then create a job in the dashboard under Analytics & Logs → Logpush → Workers trace events. To keep logs on Cloudflare, push to an R2 bucket of its own (for example `remotessd-logs`) with a lifecycle rule that deletes objects after 30 days, so logs never outlive the deletion promise below. Workers Trace Events carry each request's URL (`Event.Request.URL`), which can hold a ticket, a sign-in token or an older client's key: leave that field out of the job's fields.

## Metrics

`GET /__stats` (admin key) is the quick request meter: `requests` is the larger of `driveRequests` (operations the drives served, kept in each drive) and `workerRequests` (every request the Worker answered, from `ops_hourly` below, including account API calls and the MCP server's calls through its service binding), with `cap` when `DRIVE_CAP` is set. Requests the MCP Worker answers on its own (OAuth and discovery) are not in it; see that Worker's dashboard.

`GET /api/admin/metrics?hours=24` (up to 2,160 hours) returns:

- `hourly`: one row per hour with `requests`, `errors`, `refusals`, `busy` (ECONFLICT and EBUSY answers), `quota`, `emails`, `accounts` (new), `clones`, `clone_fail`, `webhooks`, `webhook_fail`, `alarm_fail`, `ops` (operations billed to drives), `rows_written` and `rows_read` (Durable Object SQLite), `r2_a` and `r2_b` (R2 class A and B calls made by drives), `alerts`, plus `errorRate` and `busyRate`.
- `totals` over the period, and `estimatedUsd`: what the counted work costs at list prices (Worker requests, SQLite rows, R2 calls, emails). Storage and Durable Object duration are not in it.
- `storage`: total bytes stored over all drives (current files plus 30-day history) and the number of drives.
- `accounts`: total and paid.
- `topDrives`: the ten drives with the most operations this month, for spotting abuse.

```
curl -s "$APP/api/admin/metrics?hours=24" -H "x-admin-key: $ADMIN" | jq '.totals, .storage, .topDrives[:3]'
```

### How counting works, and what it costs

Counters are kept in memory and added to the D1 table `ops_hourly` with one upsert per flush. A Worker isolate flushes at most every 30 seconds, and within 2 seconds when it has a rare event (an error, an email, a sign-up, a clone, a webhook). A drive flushes with its own usage (every 200 operations, or 30 seconds after activity) and also records its storage and month's operations in `drive_usage`. Request and refusal counts are therefore approximate: an isolate that is shut down loses up to 30 seconds of them. Operations, rows and R2 calls come from the drives' own metering and are close to exact.

Cost: each flush is one D1 row written ($1.00 per million beyond the 50 million included in Workers Paid). A busy isolate writes at most 2,880 rows a day. A drive writes two rows per flush, and they are charged to that drive as 4 operations, so plan margins hold.

Analytics Engine was the alternative. It costs about the same at this scale (10 million data points a month included, then $0.25 per million), but reading it needs an API token with Account Analytics access, and its 3-month retention makes storage totals harder. If D1 write volume ever becomes a concern (thousands of flushes a second), move the Worker counters to Analytics Engine first; the drive side can stay on D1.

## Alerts

A cron trigger (every 10 minutes, `triggers.crons` in `wrangler.jsonc`) checks the current and the previous hour of `ops_hourly`. A rule fires when either hour is over its limit:

| rule | variable | default (per hour) | why |
|---|---|---|---|
| error rate | `ALERT_ERROR_RATE` | 0.02, with at least 20 errors | something is broken |
| busy rate | `ALERT_BUSY_RATE` | 0.05, with at least 50 | writers fighting over files, or a client bug |
| SQLite rows written | `ALERT_ROWS_WRITTEN_HOURLY` | 5,000,000 (about $5) | the biggest cost driver |
| R2 class A calls | `ALERT_R2_CLASS_A_HOURLY` | 500,000 (about $2.25) | upload storms |
| emails | `ALERT_EMAILS_HOURLY` | 300 | sign-up spam |
| new accounts | `ALERT_ACCOUNTS_HOURLY` | 200 | sign-up spam |
| requests | `ALERT_REQUESTS_HOURLY` | 0 (off) | traffic spikes |
| Stripe webhook failures | `ALERT_WEBHOOK_FAILURES` | 1 | paid plans stop being applied |
| drive alarm failures | `ALERT_ALARM_FAILURES` | 20 | cleanup or history moves failing |
| clone job failures | `ALERT_CLONE_FAILURES` | 20 | git hosts refusing, or a bug |

A value of 0 turns a rule off. Firing rules are always logged (`event: "alert"`). When `ALERT_EMAIL` is set, they are also emailed to that address through the same Email Sending binding and `EMAIL_FROM` as sign-in emails. The email is rate-limited: each rule at most once per `ALERT_COOLDOWN_MIN` (default 360 minutes), and at most `ALERT_MAX_PER_DAY` alert emails a day (default 6).

To check the rules by hand, or to test the email:

```
curl -s -X POST "$APP/api/admin/alerts/check" -H "x-admin-key: $ADMIN" -H "content-type: application/json" -d '{"send":false}'
```

To test delivery, deploy once with a threshold that is sure to fire (`npx wrangler deploy --var ALERT_REQUESTS_HOURLY:1`), call it with `{"send":true}`, then deploy again without the override.

### Cloudflare dashboard notifications to turn on

The in-app alerts watch what the app counts. Cloudflare's own notifications watch the bill and cover what the app can't see, such as Durable Object duration and storage:

1. **Usage-based billing alerts:** Notifications → Add → *Usage Based Billing*. Add one per product with a threshold well under what you expect: Workers requests, Durable Objects (requests, duration, SQLite rows written, storage), R2 (class A operations, storage) and D1 (rows written).
2. **Billing budget alerts**, where the account offers them (Manage Account → Billing): a monthly spend alert at, for example, 50% and 90% of the budget.
3. **Worker errors:** in Workers & Pages → the Worker → Observability, check the error rate and set an alert where the account offers it. The in-app `error_rate` rule covers the same ground for the API and drives.
4. **Stripe:** in the Stripe dashboard, Developers → Webhooks → the endpoint, make sure the account's email gets Stripe's notices about failing webhook deliveries.
5. **Uptime:** the `uptime/` Worker (below) emails when an address stops answering. It runs on Cloudflare too, so for an outage of the whole account or of Cloudflare's Workers runtime, add a monitor outside Cloudflare on `$APP/__health` as well (any provider).

Health Checks and their notifications need a Pro zone or higher, so on a Free zone the uptime Worker does that job.

To create the usage notifications from a script instead of the dashboard, use the Notifications API with a token that has *Account → Notifications → Edit*:

```
curl -s "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/alerting/v3/available_alerts" -H "authorization: Bearer $TOKEN"   # the billing_usage_alert products
curl -s -X POST "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/alerting/v3/policies" -H "authorization: Bearer $TOKEN" \
  -H "content-type: application/json" -d '{"name":"remoteSSD: Workers requests","alert_type":"billing_usage_alert","enabled":true,
  "mechanisms":{"email":[{"id":"ops@example.com"}]},"filters":{"product":["worker_requests"],"limit":["20000000"]}}'
```

One policy covers one product. `available_alerts` doesn't list the product names; these are accepted: `worker_requests`, `worker_durable_objects_requests`, `worker_durable_objects_duration`, `d1_rows_read`, `d1_rows_written`, `d1_storage`, `r2_class_a_operations`, `r2_class_b_operations` and `r2_storage`. The Workers Paid monthly included amount is a sensible first `limit` (10 million Worker requests, 1 million Durable Object requests, 25 billion D1 rows read, 50 million D1 rows written, 1 million R2 class A and 10 million class B operations), so the first email means the bill is about to grow. Usage alerts are account-wide: on an account shared with other projects they count everything on it.

## Status page

`status/` is a small Worker of its own, so it keeps working when the app's Worker is broken. It probes `/__health` of each deployment in `TARGETS` (cached for 60 seconds per Cloudflare location, so visitors can't turn it into a flood of probes) and lists the incidents in `INCIDENTS`. `GET /` is the page (HTTP 503 when something is down, so monitors can watch it too) and `GET /api` is the same as JSON.

```
cd status
npx wrangler deploy
```

Edit `TARGETS` and `INCIDENTS` in `status/wrangler.jsonc` and deploy again to post an incident:

```jsonc
"TARGETS": "[{\"name\":\"App, API and drives\",\"url\":\"https://app.example.com\"},{\"name\":\"Website\",\"url\":\"https://example.com\",\"path\":\"/\"}]",
"INCIDENTS": "[{\"date\":\"2026-12-01\",\"title\":\"Slow sign-in emails\",\"status\":\"resolved\",\"body\":\"Delayed by up to 10 minutes.\"}]"
```

A target with a `path` other than `/__health` only needs a 2xx answer. A Worker can't fetch another Worker of the same account through workers.dev (Cloudflare error 1042), so a workers.dev target needs a service binding: add `"services": [{ "binding": "APP", "service": "<worker name>" }]` and `"service": "APP"` to the target.

Later, the page can be served as `status.<your domain>`: add `"routes": [{ "pattern": "status.example.com", "custom_domain": true }]` and set `workers_dev` to false. Keep it on a different zone from the app if you can, so a DNS or zone problem doesn't take both down.

## Uptime monitor

`uptime/` is a cron-only Worker (`remotessd-uptime`, no route and no workers.dev address). Every 2 minutes it checks each target in `TARGETS` and emails `ALERT_EMAIL` when one goes down and again when it is back. The status page can't do this: it only probes when someone opens it.

| target | check |
|---|---|
| `https://app.remotessd.com/__health` | 200 with `"ok":true` (the Worker runs and D1 answers) |
| `https://mcp.remotessd.com/mcp` | 401 with `missing_credentials` (the MCP Worker and its OAuth layer answer) |
| `https://remotessd.com/` | 200, page mentions remoteSSD |
| `https://status.remotessd.com/api` | 200 with the status JSON |

A failed probe is retried once after 3 seconds. A target counts as down after `FAIL_RUNS` failed runs in a row (default 2, so about 4 minutes), and each change is emailed once. The state lives in one Durable Object, because cron runs start in different Cloudflare locations. Each run logs only when something failed or changed (`event: "uptime"`, `uptime_email_sent`, `uptime_email_failed`).

```
cd uptime
npx wrangler deploy
printf '%s' ops@example.com | npx wrangler secret put ALERT_EMAIL
```

`EMAIL_FROM` has to be on the domain that has Cloudflare Email Sending enabled (the app's sender domain). Cost: about 22,000 cron runs a month, each one Durable Object call and four subrequests (one of them a D1 query in the app), well under $0.05 a month.

To test delivery, deploy once with an extra target that is sure to fail and `FAIL_RUNS` 1, wait for the email, then deploy again without the overrides:

```
npx wrangler deploy --var FAIL_RUNS:1 --var TARGETS:'[{"name":"Delivery test","url":"https://example.com/__missing"}]'
npx wrangler deploy
```

Offline tests of the logic: `node uptime/test/test-check.mjs`.

## Sign-up limits

Every sign-in or agent sign-up sends an email, and Cloudflare Email Sending has a daily quota for the whole account (sign-ins, alerts and the uptime monitor share it). So emails anyone can trigger are limited, and the limits for addresses that have no account yet are tighter than for people who already have one. In order (src/email.js, `emailGuard`):

| rule | applies to | limit | refusal |
|---|---|---|---|
| `EMAIL_RL` rate-limit binding | every email, per network (Cloudflare location, approximate) | 20 a minute | 429 `ERATE`, wait a minute |
| per address | every email | 5 an hour and 5 a day of each kind | 429 `ERATE` |
| `NEW_EMAIL_PER_IP_HOURLY` | new addresses, per network, sign-in links and agent sign-ups together, counted in D1 (exact, every location) | 3 an hour | 429 `ERATE`, says how many minutes to wait |
| `NEW_EMAIL_HOURLY` | new addresses, whole deployment, each kind | 500 an hour | 429 `ERATE`, says how many minutes to wait |
| `NEW_OAUTH_PER_IP_HOURLY` | new accounts made through Google or GitHub sign-in (no email is sent), per network, counted in D1 (`links.new_addr=2`) | 100 an hour (a room of people on one network, such as a conference, can all sign up) | the sign-in page shows "too many new accounts from this network" |
| Turnstile (`TURNSTILE_SECRET`) | new addresses, sign-in links only (web app and MCP sign-in page) | token must pass siteverify | 400 `ECAPTCHA`; 503 `EUNAVAIL` if siteverify can't be reached (fails closed) |

"New" means the address had no account when the email was asked for; such rows are marked `new_addr=1` in `links` and `joins` (migration `0006_new_address_guard.sql`), and only they count toward the two new-address limits. People who already have an account need no Turnstile token, so they can sign in even if the widget doesn't load. Agent sign-ups (`POST /api/join`) are made by programs that can't solve a challenge, so they rely on the per-network cap. A value of `0` turns a limit off. Every refusal carries `retry_after` (seconds) and a `Retry-After` header.

The per-network limits need the caller's IP. The MCP server signs people in through its service binding, where requests carry no `cf-connecting-ip`, so it passes the browser's IP in `x-rssd-client-ip`. The app Worker believes that header only on requests that come in through its `McpBinding` entrypoint, which only a service binding in the same account can reach (`"entrypoint": "McpBinding"` in mcp/wrangler.jsonc); from the internet the header is ignored.

Turnstile setup: create one widget (managed mode) whose hostnames are the app's and the MCP server's, put its sitekey in `TURNSTILE_SITEKEY` in both worker/wrangler.jsonc and mcp/wrangler.jsonc (it is public), and store its secret with `npx wrangler secret put TURNSTILE_SECRET` on the app Worker. The web app gets the sitekey from `GET /api/config` (`turnstileSiteKey`, null when the check is off). The widget stays hidden unless Cloudflare wants a click. Test deployments use Cloudflare's test pair, sitekey `1x00000000000000000000BB` (always passes, invisible) or `1x00000000000000000000AA` (always passes, visible) with secret `1x0000000000000000000000000000000AA`; secret `2x0000000000000000000000000000000AA` always fails. A widget can't list workers.dev hostnames you don't own, so a real widget only works on your own domain.

When Email Sending refuses because the daily quota or a rate limit is used up (`E_DAILY_LIMIT_EXCEEDED` and similar), the request answers 503 `EUNAVAIL` "We can't send sign-in emails right now; please try again later." with `Retry-After`, the unsent link is removed, and `email_failed` and `email_unavailable` are logged. The web app and the MCP sign-in page show that message. Ask Cloudflare for a higher quota before launch traffic needs it. To see the message on a test deployment, set the var `EMAIL_SIMULATE_ERROR=E_DAILY_LIMIT_EXCEEDED` (ignored when `ENV=production`).

When D1 is overloaded (its request queue is full), account API calls answer 503 `EBUSY` "remoteSSD is busy right now; try again in a moment" with `Retry-After: 5` instead of an internal error. Expired sign-in links and agent sign-ups are removed by the cron (see "Retention purge"), not on each request.

To slow down sign-up spam, lower `NEW_EMAIL_PER_IP_HOURLY` or `NEW_EMAIL_HOURLY` (vars, a deploy), or set `MAX_ACCOUNTS`; to raise capacity for a launch, raise `NEW_EMAIL_HOURLY` after the email quota is raised.

## Rate limiting at the edge

One WAF rate-limiting rule on the zone blocks a single address that floods the API, before the Worker runs (blocked requests are not billed). See `docs/launch.md` §4 for the rule. On a Free zone the expression can only use the URI path, the period and the block are 10 seconds, and the only counting key is the IP.

The threshold is set far above what clients do, because a mount on a fast link is bursty by design: it keeps up to 64 requests in flight (24 connections), reads ahead 16 chunks per file and fetches listings 8 at a time. Measured clients averaged 30 to 50 requests a second over a whole `git clone` or `npm install`, and one drive serves about 1,000 operations a second at most (`docs/benchmarks.md`). The limit is therefore 10,000 requests per 10 seconds per IP: no single client, and no small office behind one address, gets near it, while one address sending more than a drive can serve is cut off for 10 seconds at a time. Agents over MCP make a few requests a second at most.

A blocked client gets HTTP 429 from Cloudflare (not JSON) for 10 seconds. The mount, the CLI and the SDKs treat a 429 as a refusal, not something to retry, so the operation fails; that is why the limit sits so far above normal use. Check Security → Events in the dashboard for the rule's hits, and raise the limit if a real client ever shows up there.

### Wrong keys

The app Worker refuses clients that keep sending wrong keys before they wake a drive (`src/badkey.js`):

| counts | limit | over the limit | shared count (optional binding) |
|---|---|---|---|
| wrong-key answers per network (client IP) and drive | 20 a minute | that drive is refused to that network for a minute | `AUTH_RL` |
| different drives a network sends wrong keys for | 60 a minute | every drive is refused to that network for a minute | `AUTH_IP_RL` |

Three counts decide, and any of them blocks:

- Each Worker isolate counts on its own. A client that keeps its connection open (the mount, the CLI, the
  SDKs) keeps reaching the same isolate, so this one stops a stale client quickly and costs nothing.
- The drive's Durable Object counts the wrong keys it sees per network, in memory only (the address is never
  stored), so it is exact even for a client that opens a new connection for every request. Past 20 in a
  minute it refuses every key from that network, the right one included, with `429 ERATE` until the minute
  is over, and each isolate that gets that answer refuses the network and drive itself from then on. Each
  such request still wakes the drive until every isolate it lands on has seen the refusal.
- The rate-limit bindings add a count shared across the Cloudflare location. It is approximate and in
  practice lets many more requests through than its limit (measured: about 5 of 200 quick wrong-key
  requests refused), so it only ever blocks sooner. Each binding needs a `namespace_id` that is unique on
  the account.

Refusals are `429 {"errno":"ERATE","retry_after":<s>}` with a `Retry-After` header, logged as `refusal`
events. A person refused this way usually has a client with a revoked or expired key on that drive (the
mount, a script, an agent); other drives on the same network are unaffected. Requests with the right key
for that drive from that network are refused too until the minute is over, so fix or stop the stale
client.

A key with a well-formed but made-up drive id reaches a Durable Object that has never been created. It
answers `401 EAUTH` ("unknown key", the same as a wrong key for a real drive) and stores nothing: a drive's
tables are created only by its first sign-in (or, on a dev deployment, by the dev key). Durable Objects
that earlier versions created this way hold only empty tables; they cost a few KB each and can be left.

## Backups

What holds data, and how it is protected:

| data | where | built-in recovery | what to run |
|---|---|---|---|
| file tree, small files, history, keys, usage | one Durable Object per drive (SQLite) | point-in-time recovery, any second of the last 30 days | the drive restore (below) |
| file contents | R2 bucket `remotessd-chunks` | none on R2's side; the drive keeps 30 days of history and deletes chunks only after that | `ops/r2-lifecycle-check.sh` |
| accounts, billing, sign-in links, counters | D1 `remotessd-db` | Time Travel, any minute of the last 30 days | `ops/d1-backup.sh` |

### D1: Time Travel and exports

Time Travel is always on. To see the current bookmark, or the one for a time:

```
npx wrangler d1 time-travel info remotessd-db
npx wrangler d1 time-travel info remotessd-db --timestamp 2026-12-01T10:00:00Z
```

`worker/ops/d1-backup.sh` records the current bookmark and writes a full SQL export (gzip, mode 600) to `./backups` (gitignored). With `BACKUP_BUCKET` set it also stores the export in that R2 bucket. It deletes local exports older than 30 days. Run it daily from a trusted machine or CI:

```
cd worker
BACKUP_BUCKET=remotessd-backups ops/d1-backup.sh remotessd-db
```

An export blocks other queries while it runs (seconds for a small database), so run it at a quiet hour. Exports contain email addresses: keep them private, and keep them no longer than 30 days (see "Deletion requests"); for an R2 backup bucket, add a lifecycle rule that expires `d1/` after 30 days.

### R2 lifecycle sanity check

The drive deletes chunks itself once no file or kept version uses them and the 30-day window has passed. An R2 lifecycle rule that expires or moves objects would silently break files and restores.

```
cd worker
ops/r2-lifecycle-check.sh remotessd-chunks
```

It fails (exit 1) if any rule deletes objects or changes their storage class. A rule that aborts incomplete multipart uploads is fine; R2 adds one (7 days) to new buckets. Run it after any bucket change, and monthly.

## Runbook

### Restore one person's drive to a point in time

Restore rolls the drive's whole tree and history back to a moment in the last 30 days. Current keys and usage are kept. Every change made by that moment is kept and none after it (see "Whole-drive restore" in `docs/api.md` for the precision). The answer carries an `undo` bookmark; `POST /d/-/restore?bookmark=<undo>` with the same kind of key puts back what the restore rolled away.

The person can do it themselves from the web app, or with their session key:

```
curl -X POST "$APP/d/-/restore?t=<unix ms>" -H "authorization: Bearer <session key>"
```

For support, get a short audited session for the account (5 to 60 minutes) and use it the same way:

```
curl -s -X POST "$APP/api/admin/accounts/session" -H "x-admin-key: $ADMIN" -H "content-type: application/json" \
  -d '{"email":"user@example.com","ttl":900}'
# -> {"session":"rssd_...","drive":"...","expiresIn":900}
curl -X POST "$APP/d/-/restore?t=1764583200000" -H "authorization: Bearer rssd_..."
curl -X POST "$APP/api/auth/logout" -H "authorization: Bearer rssd_..."
```

A single file can be brought back from its history instead (the web app's version list, or `GET /d/-/versions?path=` and restore one version, see `docs/api.md`). That is gentler than a whole-drive restore.

Limits: a drive less than about a minute old can't be restored, and requests in flight during the restore fail and must be retried by the client.

### Recover from a bad deploy

```
npx wrangler deployments list                 # recent versions, newest first
npx wrangler rollback                         # back to the previous version
npx wrangler rollback <version-id> -m "why"   # or to a chosen one
```

A rollback switches code only. It does not undo D1 migrations or Durable Object class migrations, and it keeps secrets and bindings as they are now. So:

- Write D1 migrations that only add (new tables, new columns with defaults), so older code keeps working with the newer schema.
- Never rename or delete a Durable Object class in the same deploy as other changes.
- If a deploy wrote bad data to D1, restore D1 with Time Travel after the rollback: `npx wrangler d1 time-travel restore remotessd-db --timestamp <before the deploy>`. Anything written since is lost, so check `ops_hourly` and the logs first.
- Deploy the web app and the Worker together (one `wrangler deploy` does both), so a rollback keeps them matched.

Then check `$APP/__health`, `GET /api/admin/metrics?hours=2` (errors should fall) and the logs.

### Rotate secrets

Each `wrangler secret put` takes effect within seconds, with no deploy.

| secret | how | effect |
|---|---|---|
| `ADMIN_KEY` | `openssl rand -hex 32 \| npx wrangler secret put ADMIN_KEY` | the old key stops working at once; update monitoring scripts |
| `STRIPE_WEBHOOK_SECRET` | Stripe dashboard → Webhooks → the endpoint → Roll secret (keep the old one valid for a while), then `secret put` the new one | events signed with the old secret fail until it is updated; Stripe retries them |
| `STRIPE_SECRET_KEY` | Stripe dashboard → API keys → roll (or a new restricted key), then `secret put` | checkout and the portal fail between the roll and the update |
| `LOG_SALT` | `secret put` a new random value | email hashes in logs and in `deletions` change from then on; old ones no longer match |
| `TEST_KEY`, `KEY` | test deployments only; never set them in production | |

People's sessions and agent keys are not secrets of the deployment: only their SHA-256 hashes are stored, in each drive. A person turns their own keys off in the web app; an operator turns all of an account's keys off with `revoke-keys` below.

### Revoke all keys of an abusive account

Find the account (by email or drive id) and look at it. The answer has no email address:

```
curl -s -X POST "$APP/api/admin/accounts/lookup" -H "x-admin-key: $ADMIN" -H "content-type: application/json" -d '{"email":"user@example.com"}'
```

Then either:

- `POST /api/admin/accounts/revoke-keys` with `{"drive":"..."}`: turns off every session, agent key and download link, and closes the change feed. The person can sign in again.
- `POST /api/admin/accounts/suspend`: the same, and every key, including new sign-ins, is refused with `403 ESUSPENDED` until `POST /api/admin/accounts/unsuspend`. Data stays and keeps its 30-day history.

Every action is logged as `admin_action`. If the abuse is sign-up spam rather than one account, lower `NEW_EMAIL_PER_IP_HOURLY` and `NEW_EMAIL_HOURLY` ("Sign-up limits"), or set `MAX_ACCOUNTS`.

### Deletion requests (erasure)

People can delete their own account: Account → Delete account in the web app, or `DELETE /api/account` with a session signed in within the last 10 minutes and the account's email as confirmation (docs/api.md, "Deleting an account"). It runs the same steps as the admin delete below, is logged as `account_self_delete` (with the salted email hash, never the address) and its progress shows in `GET /api/admin/accounts/delete?drive=`. Use the admin delete for requests that reach you by email or support.

To delete an account and all its data for someone, confirm with the account's drive id (from `lookup`) so a typo can't delete the wrong account:

```
curl -s -X POST "$APP/api/admin/accounts/delete" -H "x-admin-key: $ADMIN" -H "content-type: application/json" \
  -d '{"email":"user@example.com","confirm":"<drive id>"}'
# -> 202 {"drive":"...","account":"...","state":"deleting","stripeCustomer":"deleted"|"none"}
curl -s "$APP/api/admin/accounts/delete?drive=<drive id>" -H "x-admin-key: $ADMIN"
# -> {"state":"done","objects":<R2 objects deleted>,"r2ObjectsLeft":0,"accountRow":false,...}
```

What it does, in order:

1. If the account has a Stripe customer, deletes it in Stripe, which also cancels any subscription at once. If that fails, nothing else is done and the request can be repeated.
2. Turns off every key and closes the change feed, so the drive refuses everything from then on (`410 EGONE`).
3. Deletes the account's rows in D1: `accounts`, `billing`, `links` and `joins`. A record stays in `deletions` with the drive id, the account id, the salted email hash and the times, as proof of erasure without the address. It is kept for 12 months (see "Retention purge").
4. In the background (Durable Object alarms), deletes every R2 object under the drive's prefix (file chunks, packs of small files, clone checkpoints), the state of the drive's clone jobs, and then all of the drive's Durable Object storage (tree, small files, history, keys, usage). `state` turns to `done` when that is finished.

What is kept, and for how long. Tell the person this in your privacy policy:

- **D1 Time Travel** keeps the deleted rows restorable for 30 days, then they are gone. Don't restore D1 to a time before a deletion without deleting that account again.
- **Durable Object point-in-time recovery** keeps the drive's old states for 30 days.
- **The `deletions` record** is kept for 12 months, then removed by the retention purge.
- **D1 exports**, if you run `ops/d1-backup.sh`, are deleted after 30 days (see "Backups"). Only promise this if the exports run.
- **Workers Logs** keep 7 days of logs, which hold no email addresses or file contents.
- **Stripe** keeps invoices and payments as the law requires; this is outside remoteSSD.
- **R2 objects** are deleted at once and can't be recovered.

Signing up again with the same address afterwards creates a new, empty account.

### Retention purge

The same cron that checks the alerts (every 10 minutes) runs `purgeExpired` in `src/ops.js`, which deletes from D1:

- rows in `deletions` whose deletion finished (or, if it never finished, was requested) more than 365 days ago (`DELETION_RETENTION_DAYS`);
- sign-in links (`links`) and agent sign-ups (`joins`) more than a day past their expiry. These are also cleaned up when new ones are created, so the cron only matters on a quiet deployment.

A purge that removes deletion records logs `deletions_purged` with the count; a failure logs `purge_failed` and is retried on the next run. To check it:

```
npx wrangler d1 execute remotessd-db --remote --command "SELECT COUNT(*) AS n, MIN(requested) AS oldest FROM deletions"
```

`oldest` should never be more than about 365 days ago.

## Secrets and configuration

| name | kind | what |
|---|---|---|
| `ADMIN_KEY` | secret | admin endpoints, `/__stats` |
| `LOG_SALT` | secret | salt of the email hashes in logs and `deletions` |
| `TURNSTILE_SECRET` | secret | Turnstile widget secret; when set, new addresses must pass the check ("Sign-up limits") |
| `TURNSTILE_SITEKEY` | var | the widget's sitekey (public); on the app Worker and the MCP Worker |
| `NEW_EMAIL_HOURLY` | var | emails an hour to new addresses over the deployment, each kind (default 500) |
| `NEW_EMAIL_PER_IP_HOURLY` | var | emails an hour to new addresses from one network (default 3) |
| `MAX_ACCOUNTS` | var | accounts that may be created; 0 = no limit |
| `EMAIL_SIMULATE_ERROR` | var | test deployments only: every send fails with this code |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | secret | paid plans (docs/billing.md); also used to delete Stripe customers |
| `ALERT_EMAIL` | var | where alert emails go; empty = alerts are only logged |
| `ALERT_*` | var | thresholds and rate limits (table under "Alerts") |
| `EMAIL_MODE`, `EMAIL_FROM` | var | the sender used for sign-in and alert emails |

`scripts/deploy.sh` applies the D1 migrations, deploys with `src/ops.js` as the entry and the alert cron, sets `ALERT_EMAIL` from the environment, creates a random `LOG_SALT` on the first deploy (keeping it afterwards) unless one is given, and sets `TURNSTILE_SECRET` when it is in the environment (staging: Cloudflare's always-pass test pair, and `NEW_EMAIL_PER_IP_HOURLY` 50 so test runs from one machine aren't capped).

D1 tables used by operations (migration `0004_ops.sql`): `ops_hourly`, `drive_usage`, `ops_alerts` and `deletions`. Apply it with `npx wrangler d1 migrations apply remotessd-db --remote` before deploying this version.

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
