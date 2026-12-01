# Billing (Stripe)

Paid plans are sold with Stripe Checkout and managed in the Stripe customer portal. The Worker (`do-proto/src/billing.js`) talks to Stripe's REST API with `fetch` and checks webhook signatures with Web Crypto. It has no Stripe library.

| Plan | Price | Limits per month |
| --- | --- | --- |
| Free | $0, no Stripe object | 1M operations, 10 GB |
| Personal | $15/month | 10M operations, 500 GB |
| Team | $40 per seat per month, seats = quantity | 20M operations and 1 TB per seat |

The limits live in `do-proto/src/plans.js`. The prices live in `do-proto/billing/stripe-setup.mjs`.

### What file history costs to run

Old versions of small files are packed into R2 objects (see "How a drive stores files and history" in
API.md). Their bytes count toward the plan's storage exactly as before, so R2 holds no more history than
the person pays storage for (a pack can outlive its own versions by at most about a day). Worst case for
one Personal drive in a month, at list prices (R2: $0.015 per GB-month, $4.50 per million writes,
$0.36 per million reads):

- writes: at most one pack per minute plus one per 1,000 versions or 4 MB, so at most about 170,000
  (about $0.80), however many saves there are;
- reads: one per read, restore, undelete or merge of an old version, each a billed operation, so at most
  10 million (about $3.60);
- storage: within the plan's 500 GB, the same R2 space a drive of big files already uses (about $7.75).

That is under $13 against the $15 price; for a Team seat it is under $25 against $40. Deleting from R2 is
free. Moving history out of SQLite ($0.20 per GB-month) lowers the cost.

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
