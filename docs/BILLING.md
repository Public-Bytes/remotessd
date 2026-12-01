# Billing (Stripe)

Paid plans are sold with Stripe Checkout and managed in the Stripe customer portal. The Worker (`do-proto/src/billing.js`) talks to Stripe's REST API with `fetch` and checks webhook signatures with Web Crypto. It has no Stripe library.

| Plan | Price | Limits per month |
| --- | --- | --- |
| Free | $0, no Stripe object | 1M operations, 10 GB |
| Personal | $15/month | 10M operations, 500 GB |
| Team | $40 per seat per month, seats = quantity | 20M operations and 1 TB per seat |

The limits live in `do-proto/src/plans.js`. The prices live in `do-proto/billing/stripe-setup.mjs`. Each
plan also limits the drive's SQLite index (file names, folders and the hot set of small files' bytes,
held in the drive's Durable Object): 0.5 GB on Free, 1 GB on Personal, 8 GB on Team. SQLite storage costs
about 13 times what R2 storage does, so it has its own limit. The hot set is held to half of it (and at
most 1 GB); colder small files move to R2 packs. Over the limit, new files and folders are refused with
507 ENOSPC (`index: true`), as when the drive's hard SQLite limit is near.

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

The row and R2 counts are measured, not estimated: the drive reads the counters of every SQLite cursor
(the numbers Cloudflare bills) and counts every R2 call. Background work a drive does for its own files
(moving history to R2, deleting expired history, writing its usage) is charged to it when it runs. The
month's total keeps the fractions; `GET /api/usage` rounds it up. On a dev deployment (`DEV=1`), a
request with the header `x-cost: 1` returns the breakdown as `_cost` (in `x-meta` for a read).

Measured on a dev deployment (`do-proto/test-metering.mjs` checks the rules; the numbers below come from
one run of every operation type):

| Operation | Operations counted | SQLite rows read / written | R2 writes / reads |
| --- | --- | --- | --- |
| `stat`, small read (up to 64 KB), `versions` | 1 | 1 / 0 | 0 / 0 |
| `list` of 100 entries with their small files | 1.3 | 102 / 0 | 0 / 0 |
| `tree` of 100 entries | 1.5 | 236 / 0 | 0 / 0 |
| `readmany` of 100 files | 1.3 | 100 / 0 | 0 / 0 |
| `search` (name or content) | 1 per 500 entries scanned | about 1 per entry | 0 / 0 |
| Small save, new file | 15 | 5 / 7 | 0 / 0 |
| Small save, new file in 3 new folders | 45 | 8 / 22 | 0 / 0 |
| Small save over an existing file (kept in history) | 17 to 19 | 11 / 8 | 0 / 0 |
| Later, moving that old version to R2 and expiring it | about 3 | | shared packs |
| `batch` of 100 new small files | 1,410 (14 each) | 501 / 705 | 0 / 0 |
| `batch` of 100 overwrites | 1,600 (16 each) | 1,102 / 802 | 0 / 0 |
| `mkdir` | 13 | 4 / 6 | 0 / 0 |
| `mv` of a file | 13 | 7 / 6 | 0 / 0 |
| `mv` of a folder of 100 files | 1,214 (12 per entry) | 509 / 606 | 0 / 0 |
| `rm` of a file | 27 | 11 / 13 | 0 / 0 |
| `undelete` | 15 | 11 / 7 | 0 / 0 |
| `read` of a big file | 1 + 1 per chunk it spans | 1 / 0 | 0 / 1 per chunk |
| `GET chunk` | 2 | 0 / 0 | 0 / 1 |
| `PUT chunk`, new 1 MB | 23 | | 1 / 0 |
| `PUT chunk`, already stored | 3 to 4 | | 0 / 0 |
| `commit` of a chunked file | 14 to 16 | 7 / 7 | 0 / 0 |
| `write` of 3 MB, new content | 67 | | 4 / 0 |
| `write` of 3 MB, content already stored | 16.5 | 8 / 7 | 0 / 0 |
| Merged save (two writers, text) | 37 | 29 / 18 | 0 / 0 |
| `read` of an old version (packed in R2) | 2 | 1 / 0 | 0 / 1 |
| `read` of a cold small file (packed in R2; it becomes hot again) | 8 | 5 / 3 | 0 / 1 |
| `readmany` of 150 cold files in one folder | 8.8 | 154 / 3 | 0 / 1 |
| `readmany` of 100 cold files in two folders | 3.5 | 101 / 0 | 0 / 2 |
| `tree?data=1` or content `search` over 400 cold files | 5.2 | 807 / 0 | 0 / 2 (1.1 MB read) |
| Later, packing a cold small file into R2 (when the hot set is full) | about 12 | about 6 written | 1 per 1,000 files or 4 MB |
| `revert` to a packed version | 22 | 17 / 10 | 0 / 1 |
| Change feed: opening it | 1 | | |
| Change feed: messages to clients, and `ping` | 0 | | |
| `/api` calls with a key (`usage`, `keys`, `me`, `links`) | 1 | | |
| The alarm that writes usage (once per burst, at most every 30 s) | about 7 | | |

Not counted: a bad, expired or turned-off key (stopped before the drive), sign-in, agent sign-up and
billing calls. Over the monthly limit, `/api` calls with a key still work, up to 2,000 a day.

Writes are the expensive part: a SQLite row written costs as much as two whole requests. A drive that
mostly reads uses about 1 operation per request; one that saves many small files uses 15 to 20 per save.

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
| Personal | $15 | $12.87 | $13.64 |
| Team, per seat (one seat; more seats share the $0.30) | $40 | $34.82 | $36.86 |

**Worst-case cost.** With metering by cost, one operation is worth at most $0.50 per million of
Cloudflare cost, whatever the operation. A plain request costs about $0.47 per million (requests $0.45,
CPU and duration about $0.02); everything else is charged at list price or above. So the worst strategy
is any mix that uses every operation, holds the full storage, fills the SQLite index and asks for every
email allowed:

| | Free | Personal | Team (per seat, one seat) |
| --- | --- | --- | --- |
| Operations at $0.50 per million | 1M: $0.50 | 10M: $5.00 | 20M: $10.00 |
| R2 storage, the plan's full amount | 10 GB: $0.15 | 500 GB: $7.50 | 1 TB: $15.00 |
| SQLite index, the plan's limit | 0.5 GB: $0.10 | 1 GB: $0.20 | 8 GB: $1.60 |
| Emails: 5 sign-in + 5 agent sign-up a day | $0.11 | $0.11 | $0.11 |
| History packs kept up to a day past expiry | under $0.01 | $0.02 | $0.04 |
| **Total** | **$0.86 (the most a Free account can lose)** | **$12.83 (net $12.87 worst)** | **$26.75 (net $34.82 worst)** |

Before metering by cost (every request one operation, a batch one per item), the same plans could cost
far more than their price. Measured per operation: a small save over a file writes about 8 SQLite rows
then and 1 to 2 later, about $11 per million operations; renaming a folder writes 6 rows per entry, so
one rename of a folder of a million files cost about $6. Personal's 10 million operations as small saves
came to about $119 a month, and renames of big folders had no practical bound. The change feed also
accepted any client message (billed, and it woke the drive), and a 2-second timer kept the drive awake
and billed after every burst.

What the model leaves out, and why that is safe:
- R2 space of chunks uploaded but never committed is charged per MB on upload (2 per MB).
- Duration: the drive holds no timers, so it hibernates between requests and the change feed costs
  nothing while idle. Waits on R2 are covered by the R2 weights; long SQLite scans by the row weights.
- Over the limit, refused requests aren't counted. A client that keeps sending is refused at the Worker
  after 20 refusals in a minute, without waking the drive.

## Abuse

- **Wrong keys.** A malformed key is refused by the Worker. A well-formed key that the drive doesn't know
  costs a Worker request and a Durable Object request. With the rate-limit binding `AUTH_RL`, a network
  that sends 20 of those in a minute is refused at the Worker for a minute.
- **Sign-in and agent sign-up emails.** Per address: 5 an hour and 5 a day of each kind. Per network:
  `EMAIL_RL` (5 a minute). Addresses without an account: at most `NEW_EMAIL_HOURLY` emails an hour over the
  whole deployment (default 100), so a flood of sign-ups for made-up addresses costs at most about $25 a
  month in email and can't lock existing accounts out of signing in.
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

Use a shell where nothing is logged, and don't paste keys into files in the repo. `$PROD_CONFIG` is the production wrangler config (`do-proto/wrangler.jsonc`). `$PROD_URL` is the production Worker URL, for example `https://app.remotessd.com`. `$PROD_DB` is the production D1 database name.

### 1. Decide two Stripe account settings first

1. **Managed Payments.** Stripe turns on Managed Payments (Stripe acts as merchant of record and handles sales tax and VAT) by default for new accounts. The Worker turns it off on its Checkout sessions unless the Worker var `MANAGED_PAYMENTS` is `on`. The tested path is off. If you want Stripe as merchant of record, set `MANAGED_PAYMENTS=on` and run a live smoke test (step 7), because that path wasn't testable in the sandbox. The products already carry SaaS tax codes, which it requires.
2. **Failed payments.** In Dashboard, Settings, Billing, Subscriptions and emails, Manage failed payments, choose the retry schedule. For "if all retries fail", pick "cancel the subscription" (this was tested) or "mark the subscription as unpaid". Either one moves the account to Free. Turn on the customer emails for failed payments there too.

### 2. Create the products, prices and portal configuration

```sh
cd do-proto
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
- `MANAGED_PAYMENTS`: see step 1.

Production must not set `DEV`. With `DEV` unset, the test-clock option on checkout is off.

### 5. Deploy

```sh
npx wrangler deploy -c "$PROD_CONFIG"
```

### 6. Check the portal in the Dashboard

In Settings, Billing, Customer portal, select the configuration with metadata `app=remotessd`. Add the business name, the privacy policy URL and the terms of service URL. The script sets the headline only. Leave the products as the script set them.

### 7. Smoke test in live mode

1. Sign in, run `POST /api/billing/checkout {"plan":"personal"}`, open the URL and pay with a real card.
2. Check that `GET /api/billing` shows `personal` and `active` within a few seconds.
3. In the Dashboard, check that the webhook endpoint shows successful deliveries.
4. Cancel in the portal, then refund the charge in the Dashboard. To remove the test subscription at once, cancel it immediately in the Dashboard. The account goes back to Free.

### Turning billing off in an emergency

Disable the webhook endpoint in the Dashboard. Plans then stay as they are until it's turned back on. The Worker reads the current state from Stripe on every event, so the next event for a subscription catches it up. To catch up at once, resend the missed events from the Dashboard (Workbench, Events).

## Testing (sandbox)

`do-proto/test-billing.mjs` runs the full flow against a dev-mode Worker (`do-proto/wrangler.dev.jsonc`) with the sandbox keys:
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
