# Billing (Stripe)

Paid plans are sold with Stripe Checkout and managed in the Stripe customer portal. The Worker (`worker/src/billing.js`) talks to Stripe's REST API with `fetch` and checks webhook signatures with Web Crypto. It has no Stripe library.

| Plan | Price | Limits per month |
| --- | --- | --- |
| Free | $0, no Stripe object | 1M operations, 10 GB |
| Starter | $5/month | 3M operations, 100 GB |
| Personal | $15/month | 10M operations, 500 GB |
| Team | $40 per seat per month, seats = quantity | 20M operations and 1 TB per seat |

The limits live in `worker/src/plans.js`. The prices live in `worker/billing/stripe-setup.mjs`. Each
plan also limits the drive's SQLite index (file names, folders and the hot set of small files' bytes,
held in the drive's Durable Object): 0.5 GB on Free and Starter, 1 GB on Personal, 8 GB on Team. At about 500 bytes
per file or folder, that is about 1 million files and folders on Free, 2 million on Personal and 16 million
on Team, whatever their size (file history counts too; [api.md](api.md) has the details). SQLite storage costs
about 13 times what R2 storage does, so it has its own limit. The hot set is held to half of it (and at
most 1 GB); colder small files move to R2 packs. Over the limit, new files and folders are refused with
507 ENOSPC (`index: true`), as when the drive's hard SQLite limit is near.

## Team members

On the Team plan the owner adds people by email on the Members page (`/members`). The owner has one seat,
so a drive takes seats - 1 members. Each member signs in with their own email (code, link, Google or GitHub)
and lands in the team drive; someone in several team drives, or with a drive of their own, switches on the
Account page. Members make their own agent keys, which carry their email, and list or turn off only those.
They can't see billing, restore the whole drive or delete the account. Removing a member, or the drive
leaving the Team plan, turns off their sessions and keys at once. With fewer seats than members, the members
added last lose access first, until seats are added or someone is removed. An agent can ask to add a list of
people (`POST /api/members/request`, MCP tool `add_team_members`); it gets a link, and nobody is added until
the owner opens it and confirms. API details: [api.md](api.md).

## What counts as an operation

Operations are metered by what a request costs to run. Every request that reaches the drive with a valid
key counts **1 operation**. That covers the Worker request and the Durable Object request every call
makes, and a little CPU. The rest of the request's cost is added on top, in fractions of an operation:

| What the request uses | Operations | Why (list price) |
| --- | --- | --- |
| The request itself | 1 | Worker $0.30/M + Durable Object $0.15/M requests, CPU |
| Each SQLite row written (index entries count as rows) | 2 | $1.00 per million rows written |
| Each SQLite row read | 1/500 | $0.001 per million rows read |
| Each object written to R2 (a chunk, a pack of history) | 10 | Class A, $4.50 per million, plus the wait |
| Each object read from R2 (a chunk of a big-file read, an old version) | 1 | Class B, $0.36 per million, plus the wait |
| Each MB hashed, chunked, base64-encoded, or read back from R2 by the drive | 0.5 | about 10 ms of CPU, $0.02 per CPU-second |
| Each MB uploaded with `PUT chunk` | 2 | the R2 space a chunk holds before a commit counts it (up to about 1.3 days) |
| Each run of the drive's alarm | 1 | a Durable Object request and its wait |
| Each second a server-side clone job runs | 3.2 | Durable Object duration, $12.50 per million GB-s at 128 MB |
| Each call between a clone job and the drive, and each run of the job's alarm | 1 | a Durable Object request |

The row and R2 counts are measured, not estimated: the drive reads the counters of every SQLite cursor
(the numbers Cloudflare bills) and counts every R2 call. Background work a drive does for its own files
(moving history to R2, deleting expired history, writing its usage) is charged to it when it runs. A
server-side clone runs in its own Durable Object, which counts its own R2 calls, SQLite rows and run
time the same way and reports them to the drive with every call and at the end of every 20-second slice;
the rows the drive writes for it are counted there. The
month's total keeps the fractions; `GET /api/usage` rounds it up. On a dev deployment (`DEV=1`), a
request with the header `x-cost: 1` returns the breakdown as `_cost` (in `x-meta` for a read).

Measured on a dev deployment (`worker/test/test-metering.mjs` checks the rules; the numbers below come from
one run of every operation type, read from the `_cost` of each answer):

| Operation | Operations counted | SQLite rows read / written | R2 writes / reads |
| --- | --- | --- | --- |
| `stat`, small read (up to 64 KB), `versions` | 1 | 1 / 0 | 0 / 0 |
| `list` of 100 entries (`data=1`: with their small files) | 1 (1.3) | 102 / 0 | 0 / 0 |
| `tree` of 100 entries | 1.5 | 237 / 0 | 0 / 0 |
| `readmany` of 100 files | 1.3 | 100 / 0 | 0 / 0 |
| Server-side keyword or regex search | 1 per request plus measured work | Varies by query and files checked | Varies by file storage |
| Small save over an existing file of more than 256 bytes (kept in history) | 9 | 10 / 4 | 0 / 0 |
| Small save over an existing file of 256 bytes or less | 7 | 10 / 3 | 0 / 0 |
| Later, moving that old version to R2 (more than 256 bytes, not packed yet) | about 2 | 1 written, plus 4 per pack | 1 per pack (at least 256 KB, or an hour of saves) |
| 30 days later, expiring it | 2 | 1 written | |
| A restore point after changes (at most one a second, see `docs/api.md`) | 2, and 2 more when it expires after 30 days | 1 written (expiry: 1 written) | 0 / 0 |
| Small save, new file | 9 | 5 / 4 | 0 / 0 |
| Small save, new file in 3 new folders | 27 | 12 / 13 | 0 / 0 |
| `batch` of 100 new small files in one folder | 608 (6 each) | 402 / 303 | 0 / 0 |
| `batch` of 100 overwrites (1 KB files; 100-byte files) | 806 (8 each; 610, 6 each) | 1,400 / 400 (1,300 / 300) | 0 / 0 |
| `mkdir` | 9 | 5 / 4 | 0 / 0 |
| `mv` of a file (to another folder; 9 within one) | 11 | 7 / 5 | 0 / 0 |
| `mv` of a folder of 100 files | 1,010 (6 per entry, plus 4 per old version moved with it) | 508 / 504 | 0 / 0 |
| `rm` of a small file (more than 256 bytes; 256 or less) | 15 (13) | 15 / 7 (14 / 6) | 0 / 0 |
| `undelete` | 9 | 11 / 4 | 0 / 0 |
| `read` of a big file | 1 + 1 per chunk it spans | 1 / 0 | 0 / 1 per chunk |
| `GET chunk` | 2 | 0 / 0 | 0 / 1 |
| `PUT chunk`, new 1 MB | 23 to 27 | | 1 / 0 |
| `PUT chunk`, already stored | 3 to 4 | | 0 / 0 |
| `commit` of a chunked file | 8 (new path 12) | 14 / 3 | 0 / 0 |
| Big files uploaded with `PUT chunk` and `commit`, new content | about 23 per MB | | 1 per chunk |
| `write` of 3 MB, content already stored | 12.5 | 10 / 5 | 0 / 0 |
| Merged save (two writers, text) | 13 | 25 / 6 | 0 / 0 |
| `read` of an old version (packed in R2) | 2 | 1 / 0 | 0 / 1 |
| `revert` to a packed version | 10 | 14 / 4 | 0 / 1 |
| `read` of a cold small file (packed in R2; it becomes hot again) | 6 | 4 / 2 | 0 / 1 |
| `readmany` of 150 cold files in one folder | 15 | 162 / 6 | 0 / 1 |
| `readmany` of 100 cold files in two folders | 2.4 | 100 / 0 | 0 / 1 |
| `tree?data=1` over 400 cold files | 5.1 | 807 / 0 | 0 / 2 (1 MB read) |
| Later, packing a cold small file into R2 (when the hot set is full) | about 9 | 1 to 4 written | 1 per 1,000 files or 4 MB |
| Change feed: opening it | 1 | | |
| Change feed: messages to clients, and `ping` | 0 | | |
| `/api` calls with a key (`usage`, `keys`, `me`, `links`) | 1 | | |
| The alarm that writes usage (once per burst, at most every 30 s) | about 9 | | |
| Server-side clone of microsoft/TypeScript at depth 1 (69,719 files, about 1,100 folders, a 39 MB pack, 282 MB of files; 72 s) | 430,675 (about 6.2 per file) | 283,000 / 212,542 in the drive (3 per entry: its row and two index entries) | the job's R2 calls, run time and rows: about 5,600 operations in all |
| Server-side clone of a one-file repository (octocat/Hello-World) | about 270 | about 66 written (the file and about 20 entries of `.git`) | about 6 R2 writes |

Not counted: a bad, expired or turned-off key (stopped before the drive), sign-in, agent sign-up and
billing calls. Over the monthly limit, `/api` calls with a key still work, up to 2,000 a day.

Writes are the expensive part: a SQLite row written costs as much as two whole requests, so the drive
writes as few as it can. A save over an existing file writes 3 rows: the file's row, and the old version's
row and its entry in the history index. When the old content is a small file of more than 256 bytes,
a fourth row holds its bytes until they move to R2; that move then deletes this one row and writes no
other row of its own (each pack writes one row listing where its versions are, its chunk record and one
row of content hashes for deduplication). A version written into the history index once and never
rewritten is what makes the move cheap: before, the move rewrote the version row and its index entry
(3 rows), so a save with its later move wrote 6 rows; now it writes 5 (4 and 1). An old version of 256
bytes or less keeps its bytes in its row until it expires, because holding 256 bytes in SQLite for 30
days costs far less than the row written to move them; a save with its history then writes 3 rows in
all, not 4. Packs of old versions wait for 256 KB of them or for an hour, so a drive with few saves
pays one R2 write an hour at most, not one per minute. A new file writes 4: its row, its entries in the path and folder
indexes, and the folder's modification time (in a `batch`, once per folder). The totals of stored bytes
and of the hot set are kept in memory and written with the usage, ids are handed out by the drive in
blocks rather than by SQLite's `AUTOINCREMENT` (which rewrites a counter row on every insert), and no
index is kept that a save would have to update (such as one ordering files by last use). The inode number a mount
chooses for a file it creates becomes the entry's id, so keeping it stable writes no extra column or index
entry either (a new file still writes 4 rows).

Before these cuts, the same operations wrote two to three times as many rows (same method, same
deployment):

| Operation | Rows written before | after | Operations before | after |
| --- | --- | --- | --- | --- |
| Small save over an existing file (more than 256 bytes; 256 or less) | 10 | 4 (3) | 21 | 9 (7) |
| Small save, new file | 9 | 4 | 19 | 9 |
| `batch` item, new file / overwrite | 9 / 10 | 3 / 4 (3) | 18 / 20 | 6 / 8 (6) |
| `mkdir` | 6 | 4 | 13 | 9 |
| `mv` of a file to another folder | 6 | 5 | 13 | 11 |
| `mv` of a folder, per entry | 6 | 3 | 12 | 6 |
| `rm` of a file | 14 | 7 (6) | 29 | 15 (13) |
| Moving an old version to R2 | 5 | 1 (none for 256 bytes or less) | about 10 | about 2 (0) |
| Small save with its later move and expiry (more than 256 bytes; 256 or less) | 16 | 6 (4) | about 33 | about 13 (9) |
| Packing a cold small file | about 6 | 1 to 4 | about 22 | about 9 |
| Uploading a real `node_modules` (21,693 files up to 64 KB, 2,024 folders) in `batch` requests | | | 415,000 | 148,000 |

## Worst-case cost per plan

The rule: in the worst case (a person using the plan in the most expensive way it allows), our
Cloudflare cost per month stays below the plan's price after payment fees. Cloudflare's included
amounts (10M Worker requests, 1M Durable Object requests, 50M rows written and so on) are account-wide,
so they're taken as used up. The Workers Paid base fee ($5 a month per account) is a fixed cost, not
per plan.

**Prices used** (list prices, 2026-12-01):
- Workers: $0.30 per million requests, $0.02 per million CPU ms. Static assets are free.
  <https://developers.cloudflare.com/workers/platform/pricing/>
- Durable Objects: $0.15 per million requests (WebSocket messages in at 20:1; protocol pings, auto-responses
  and outgoing messages free), $12.50 per million GB-s of duration (128 MB per object; hibernatable idle
  time free), SQLite $0.001 per million rows read, $1.00 per million rows written (an alarm set is one row),
  $0.20 per GB-month stored. <https://developers.cloudflare.com/durable-objects/platform/pricing/>
- R2: $0.015 per GB-month, Class A (put, list) $4.50 per million, Class B (get, head) $0.36 per million,
  delete and egress free. <https://developers.cloudflare.com/r2/pricing/>
- D1: $0.001 per million rows read, $1.00 per million rows written, $0.75 per GB-month. KV (not used):
  $0.50 per million reads, $5.00 per million writes. <https://developers.cloudflare.com/workers/platform/pricing/>
- Email Sending: $0.35 per 1,000 emails past 3,000 a month. <https://developers.cloudflare.com/email-service/platform/pricing/>
- Stripe: cards 2.9% + $0.30, +1.5% for international cards, +1% for currency conversion, Billing 0.7%,
  Managed Payments 3.5%. The Managed Payments and processing fees are charged on the amount including
  sales tax or VAT. <https://stripe.com/pricing>, <https://support.stripe.com/questions/managed-payments-pricing>

**Net price.** Worst case: an international card with currency conversion and 27% VAT (the highest rate
in the EU), so 9.6% of 1.27 times the price, plus $0.30. Typical: a US card, no tax, 7.1% plus $0.30.

| Plan | Price | Net, worst | Net, typical |
| --- | --- | --- | --- |
| Free | $0 | $0 | $0 |
| Starter | $5 | $4.09 | $4.34 |
| Personal | $15 | $12.87 | $13.64 |
| Team, per seat (one seat; more seats share the $0.30) | $40 | $34.82 | $36.86 |

**Worst-case cost.** With metering by cost, one operation is worth at most $0.50 per million of
Cloudflare cost, whatever the operation. A plain request costs about $0.47 per million (requests $0.45,
CPU and duration about $0.02); everything else is charged at list price or above. So the worst strategy
is any mix that uses every operation, holds the full storage, fills the SQLite index and asks for every
email allowed:

| | Free | Starter | Personal | Team (per seat, one seat) |
| --- | --- | --- | --- | --- |
| Operations at $0.50 per million | 1M: $0.50 | 3M: $1.50 | 10M: $5.00 | 20M: $10.00 |
| R2 storage, the plan's full amount | 10 GB: $0.15 | 100 GB: $1.50 | 500 GB: $7.50 | 1 TB: $15.00 |
| SQLite index, the plan's limit | 0.5 GB: $0.10 | 0.5 GB: $0.10 | 1 GB: $0.20 | 8 GB: $1.60 |
| Emails: 5 sign-in + 5 agent sign-up a day | $0.11 | $0.11 | $0.11 | $0.11 |
| History packs kept up to a day past expiry | under $0.01 | under $0.01 | $0.02 | $0.04 |
| **Total** | **$0.86 (the most a Free account can lose)** | **$3.21 (net $4.09 worst)** | **$12.83 (net $12.87 worst)** | **$26.75 (net $34.82 worst)** |

A server-side clone doesn't change this table: everything it uses (the job's run time, its R2 calls and
SQLite rows, the rows it writes in the drive) is charged at list price or above, so it is bounded by the
plan's operations like any other request. A clone whose rows don't fit in what is left of the month is
refused before its first row is written; one that reaches the limit while it runs stops at the end of its
current slice (20 seconds of work at most past the limit).

Every plan passes: Starter costs at most $3.21 against $4.09 net in the worst case ($4.34 typical), Personal costs at most $12.83 against $12.87 net in the worst case ($13.64 typical),
Team at most $26.75 per seat against $34.82, and a Free account can lose at most $0.86 a month. The bound
holds per operation, so writing fewer rows per save doesn't change it; it makes each plan go further.
Restore points don't change it either: each is one SQLite row, charged when it is written and again
when it is deleted 30 days later, like any row, and its bytes (about 100) count toward the SQLite index.
Bytes of old versions kept in SQLite (waiting for a pack, or of 256 bytes or less) and the content
hashes of a day's packs count toward the drive's SQLite size like any metadata, so they are inside the
SQLite line above, which is charged at the plan's full limit.

### What a plan gets you

Counted with the measured costs above. Reads answered from the local cache of a mounted drive cost
nothing; every other request costs about 1 operation unless it writes.

| | Free (1M operations) | Personal (10M) | Team (20M per seat) |
| --- | --- | --- | --- |
| Small saves over existing files, with their history (about 13 each: 9 now, 2 when the old version moves to R2, 2 when it expires; 9 for files of 256 bytes or less) | about 75,000 (110,000) | about 750,000 (1.1 million) | about 1.5 million (2.2 million) |
| Clean installs of a 22,000-file project (`node_modules` of 626 MB; about 160,000 each: 148,000 measured for the small files and folders, 13,000 for 560 MB of big files) | about 6 | about 60 | about 120 |
| Clones of a 70,000-file repository (estimated at about 440,000 each: 6.2 per entry as measured above, plus about 100 MB of git pack files) | about 2 | about 22 | about 45 |
| Server-side clones of microsoft/TypeScript at depth 1 (69,719 files; 430,675 operations each, measured above) | about 2 | about 23 | about 46 |
| Reads that miss the local cache (stat, list, small read) | about 1 million | about 10 million | about 20 million |
| One-hour coding-agent sessions on a mounted project (searches, reads, 35 edits, test runs, a commit; about 930 each, measured in [benchmarks.md](benchmarks.md)) | about 1,100 (35 a day) | about 10,800 (350 a day) | about 21,500 (700 a day) |
| Hours of a file watcher on a mounted project with no changes | no limit (0 operations measured) | no limit | no limit |
| Files and folders on the drive at once (the plan's SQLite index at about 500 bytes each; not per month) | about 1 million | about 2 million | about 16 million (per drive, not per seat) |

Before the row cuts above, the same install cost about 430,000 operations (23 a month on Personal) and
a small save with its history about 33.

Before metering by cost (every request one operation, a batch one per item), the same plans could cost
far more than their price. Measured per operation: a small save over a file writes about 8 SQLite rows
then and 1 to 2 later, about $11 per million operations; renaming a folder writes 6 rows per entry, so
one rename of a folder of a million files cost about $6. Personal's 10 million operations as small saves
came to about $119 a month, and renames of big folders had no practical bound. The change feed also
accepted any client message (billed, and it woke the drive), and a 2-second timer kept the drive awake
and billed after every burst.

What the model leaves out, and why that is safe:
- R2 space of chunks uploaded but never committed is charged per MB on upload (2 per MB). A clone job
  that fails leaves its R2 objects in the drive's chunk table, and the drive's cleanup deletes them a day
  later. A clone job's own Durable Object keeps a few KB of status after it ends (about $0.20 per GB-month).
- Duration: the drive holds no timers, so it hibernates between requests and the change feed costs
  nothing while idle. Waits on R2 are covered by the R2 weights; long SQLite scans by the row weights.
- A drive that stops before its totals are written (a deploy, a crash) counts its stored bytes and hot set
  again when it starts. That reads every file row once ($0.001 per million rows) and isn't charged.
- Over the limit, refused requests aren't counted. A client that keeps sending is refused at the Worker
  after 20 refusals in a minute, without waking the drive.

## Abuse

- **Wrong keys.** A malformed key is refused by the Worker. A well-formed key that the drive doesn't know
  costs a Worker request and a Durable Object request. A key with a made-up drive id costs the same and
  stores nothing: a drive's Durable Object creates its tables only when its account signs in for the first
  time. A network that sends 20 wrong keys in a minute for one drive is refused that drive at the Worker
  for a minute (429 `ERATE` with `Retry-After`); other drives from the same network keep working, so one
  client with a revoked key doesn't lock out an office behind one address. A network that sends wrong
  keys for 60 different drives in a minute is refused every drive for a minute. The counts are kept per
  Worker isolate, plus the rate-limit bindings `AUTH_RL` and `AUTH_IP_RL` across a location (see
  operations.md, "Wrong keys").
- **Sign-in and agent sign-up emails.** Per address: 5 an hour and 5 a day of each kind. Per network:
  `EMAIL_RL` (20 a minute, every email). Addresses without an account also need a Turnstile check on the
  sign-in page (when `TURNSTILE_SECRET` is set), get at most `NEW_EMAIL_PER_IP_HOURLY` emails an hour from
  one network (default 3, sign-in links and agent sign-ups together) and at most `NEW_EMAIL_HOURLY` an hour
  of each kind over the whole deployment (default 500). Sign-ins to existing accounts never count toward
  those, so a flood of sign-ups for made-up addresses can't lock anyone out of signing in. Details:
  docs/operations.md, "Sign-up limits".
- **Many Free accounts.** Each one needs an email link clicked, and costs at most $0.86 a month (above).
  New accounts are limited by the email limits above.
- **Floods of requests** (any path, including over-limit and bad-key requests) each cost a Worker
  request, $0.30 per million. Only a rule in front of the Worker stops that; see below.

Rate-limit bindings are per Cloudflare location and approximate. Their `namespace_id` must be unique on
the account. They are optional: without them, the per-address and hourly email limits in D1 still apply.

**Set in the Cloudflare dashboard** (not in this repository's config):
1. Security, WAF, Rate limiting rules on the app's zone: for example, block an IP for 10 s after 600
   requests in 10 s to `/d/` and `/api/`. Requests blocked there never reach the Worker and aren't billed.
2. Turnstile on the sign-in and agent sign-up pages, if sign-up spam appears: it needs a site key and a
   check in `/api/auth/request` and `/api/join`.

## API

Every call except the webhook needs the person's session key (`Authorization: Bearer rssd_...`). Agent keys get 403.

- `POST /api/billing/checkout {"plan":"personal"|"team","seats":n}` returns `{url}`, a Stripe Checkout page in subscription mode. `seats` applies to Team only and can be 1 to 1000. If the account already has a live subscription, it returns 409, and the person uses the portal instead.
- `POST /api/billing/portal` returns `{url}`, a Stripe customer portal page. There the person can change the card, switch between Personal and Team, change seats, see invoices or cancel.
- `GET /api/billing` returns `{plan, planName, seats, status, renews, endsAt, paymentFailed, limits, canManage}`. `renews` is the next renewal date. `endsAt` is set instead when a cancellation is scheduled.
- `POST /api/billing/webhook` is for Stripe only. Requests without a valid signature are refused.

## How plan changes are applied

- **Events handled:** `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted` and `invoice.payment_failed`.
- **State comes from Stripe:** the webhook never trusts the event body for state. It reads the subscription back from Stripe and applies the plan and seats through the same function `/api/admin/plan` uses (`setPlan`). That function updates D1 `accounts` and the drive's Durable Object. So events that arrive late, twice or out of order can't put an account in the wrong state.
- **Replays:** processed event IDs are stored in D1 (`stripe_events`), and a repeat returns `{"duplicate":true}` without doing anything.
- **Signatures:** the signature must be valid and less than 5 minutes old.
- **Status to plan:** `active`, `trialing` and `past_due` give the subscription's plan. Any other status (`canceled`, `unpaid`, `incomplete`, `incomplete_expired`, `paused`) gives Free.
- **Cancelling:** the portal cancels at the period end. The plan stays until then. Stripe then ends the subscription, and the account falls back to Free.
- **Failed renewal:** the status becomes `past_due`, `paymentFailed` is set, and the plan is kept while Stripe retries. When the retries run out, Stripe cancels the subscription (or marks it unpaid, depending on the setting below), and the account falls back to Free.
- **Over the Free limits after falling back:**
  - Files are never deleted, and existing data stays readable.
  - Storage counts current files plus file history kept for 30 days (a big file's old version counts only
    the chunks it doesn't share with the version after it). History older than 30 days is deleted by a
    cleanup job, and the count drops.
  - Over storage, any write that would add bytes is refused with 507 ENOSPC. Deletes, moves and saves that make a file smaller still work, so the person can get back under the limit.
  - Over the monthly operation count, writes are refused with 429 EQUOTA. Reads keep the old plan's allowance until the end of that calendar month. From the next month, Free's 1M operations apply to everything.
- **Where it's stored:** D1 table `billing` (migration `0002_billing.sql`) holds the Stripe customer and subscription IDs, the status and the period end for each account.

## Launch steps for production (run by a person)

Use a shell where nothing is logged, and don't paste keys into files in the repo. `$PROD_CONFIG` is the production wrangler config (`worker/wrangler.jsonc`). `$PROD_URL` is the production Worker URL, for example `https://app.remotessd.com`. `$PROD_DB` is the production D1 database name.

### 1. Two Stripe account settings

1. **Managed Payments: on.** Stripe acts as merchant of record and handles sales tax and VAT. Production sets the Worker var `MANAGED_PAYMENTS` to `on` (`worker/wrangler.jsonc`), so Checkout sessions use it; staging and other test deployments set it to `off`, because a sandbox Managed Payments checkout can't be completed without a browser. That makes the first live purchase and refund (step 7, and section 9 of [launch.md](launch.md)) the first end-to-end run of this path, so it is a required launch step. The products already carry the SaaS tax codes it needs, and the margins above include its 3.5% fee.
2. **Failed payments.** In Dashboard, Settings, Billing, Subscriptions and emails, Manage failed payments, choose the retry schedule. For "if all retries fail", pick "cancel the subscription" (this was tested) or "mark the subscription as unpaid". Either one moves the account to Free. Turn on the customer emails for failed payments there too.

### 2. Create the products, prices and portal configuration

```sh
cd worker
read -rs STRIPE_SECRET_KEY && export STRIPE_SECRET_KEY   # paste the live secret key sk_live_..., nothing is echoed
node billing/stripe-setup.mjs --return-url "$PROD_URL/account" --webhook "$PROD_URL/api/billing/webhook"
```

- **What it creates:** the products `remotessd_personal` and `remotessd_team`, the prices with lookup keys `remotessd_personal_monthly` and `remotessd_team_seat_monthly`, a customer portal configuration and the webhook endpoint. Everything carries metadata `app=remotessd`.
- **The portal configuration:** Personal ↔ Team switching, seat changes for Team only, card changes, invoice history, and cancelling at the period end.
- **Webhook secret:** the output's `webhook.secret` (`whsec_...`) is shown only this once. Keep it for step 4.
- **Running it again** is safe. It changes only its own objects, and it stops if a product with our ID exists without our metadata.
- **To change a price later,** edit the amount in the script and run it again. The new price takes over the lookup key. Existing subscriptions stay on the old price until you move them.
- **If `--return-url`** points to a page that doesn't exist yet, use `$PROD_URL/api/billing/done`.

### 3. Apply the D1 migration

```sh
npx wrangler d1 migrations apply "$PROD_DB" --remote -c "$PROD_CONFIG"
```

### 4. Set the Worker secrets

```sh
npx wrangler secret put STRIPE_SECRET_KEY -c "$PROD_CONFIG"       # see the note on restricted keys below
npx wrangler secret put STRIPE_WEBHOOK_SECRET -c "$PROD_CONFIG"   # the whsec_ from step 2
unset STRIPE_SECRET_KEY
```

For the Worker, a restricted key (`rk_live_...`) is better than the full secret key. It needs these permissions:
- Customers: write
- Checkout Sessions: write
- Customer portal: write
- Subscriptions: read
- Prices: read
- Webhook endpoints: none

The setup script in step 2 needs the full key, or a restricted key with write access to Products, Prices, Customer portal and Webhook endpoints.

Optional Worker vars:
- `BILLING_RETURN_URL`: where Checkout and the portal send the person back. The default is `/api/billing/done`.
- `MANAGED_PAYMENTS`: `on` in production, `off` elsewhere (see step 1).

Production must not set `DEV`. With `DEV` unset, the test-clock option on checkout is off.

### 5. Deploy

```sh
npx wrangler deploy -c "$PROD_CONFIG"
```

### 6. Check the portal in the Dashboard

In Settings, Billing, Customer portal, select the configuration with metadata `app=remotessd`. Add the business name, the privacy policy URL and the terms of service URL. The script sets the headline only. Leave the products as the script set them.

### 7. Live purchase and refund (required)

Managed Payments can't be run end to end in the sandbox, so this is its first full test. Don't open sign-ups until it passes.

1. Sign in, run `POST /api/billing/checkout {"plan":"personal"}`, open the URL and pay with a real card.
2. Check that `GET /api/billing` shows `personal` and `active` within a few seconds.
3. In the Dashboard, check that the webhook endpoint shows successful deliveries.
4. Cancel in the portal, then refund the charge in the Dashboard. To remove the test subscription at once, cancel it immediately in the Dashboard. The account goes back to Free.

### Turning billing off in an emergency

Disable the webhook endpoint in the Dashboard. Plans then stay as they are until it's turned back on. The Worker reads the current state from Stripe on every event, so the next event for a subscription catches it up. To catch up at once, resend the missed events from the Dashboard (Workbench, Events).

## Testing (sandbox)

`worker/test/test-billing.mjs` runs the full flow against a dev-mode Worker (`worker/wrangler.dev.jsonc`) with the sandbox keys:
- checkout with 4242
- the upgrade and its limits
- a switch to Team and seat changes
- replayed and forged webhooks
- a cancellation reaching the period end
- the over-limit read and write rules
- a declined card at Checkout and a failed renewal with 0341
- Stripe's delivery records

How it works without a browser:
- It completes Checkout through Stripe's payment page API, as the hosted page does, with test card tokens.
- It reaches period ends by putting customers on test clocks.

See the header of that file for how to run it.

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
