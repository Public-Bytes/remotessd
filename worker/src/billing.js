// Paid plans with Stripe. No Stripe library: plain fetch to the REST API, and Web Crypto for webhook signatures.
//   POST /api/billing/checkout {plan, seats}  session key -> { url } of a Stripe Checkout page (subscription mode)
//   POST /api/billing/portal                  session key -> { url } of the Stripe customer portal
//   GET  /api/billing                         session key -> plan, seats, status, next renewal
//   POST /api/billing/webhook                 Stripe only (signature checked with STRIPE_WEBHOOK_SECRET)
// Stripe objects are found by lookup key (prices) and metadata app=remotessd (portal configuration), as set up by
// billing/stripe-setup.mjs. Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET. Optional vars: BILLING_RETURN_URL,
// MANAGED_PAYMENTS ("on" lets Stripe act as merchant of record; anything else turns it off for our sessions).
//
// The webhook never trusts the event body for state: it reads the subscription back from Stripe and applies it.
// That makes events safe to receive late, twice or out of order. Processed event IDs are kept as well.
// Plan rule: an active, trialing or past_due subscription gives its plan; any other status (canceled, unpaid,
// incomplete, incomplete_expired, paused) gives Free. A cancel from the portal takes effect at the period end,
// when Stripe ends the subscription; a failed renewal keeps the plan while Stripe retries, then Stripe ends it.
import { PLANS, limitsFor } from "./plans.js";

const VERSION = "2025-03-31.basil"; // keep in step with billing/stripe-setup.mjs
const LOOKUP = { starter: "remotessd_starter_monthly", personal: "remotessd_personal_monthly", team: "remotessd_team_seat_monthly" };
const PLAN_OF = Object.fromEntries(Object.entries(LOOKUP).map(([p, k]) => [k, p]));
const PAID = new Set(["active", "trialing", "past_due"]);
const MAX_SEATS = 1000;
const TOLERANCE = 300; // seconds a signed webhook stays valid
const J = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const enc = (s) => new TextEncoder().encode(s);
const iso = (s) => (s ? new Date(s * 1000).toISOString() : null);

function form(v, name, out = []) {
  if (v === undefined || v === null) return out;
  if (typeof v === "object") { for (const [k, x] of Object.entries(v)) form(x, name ? `${name}[${k}]` : k, out); return out; }
  out.push(`${encodeURIComponent(name)}=${encodeURIComponent(v)}`);
  return out;
}
export async function stripe(env, method, path, params, idem) {
  const q = params ? form(params).join("&") : "";
  const headers = { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "stripe-version": VERSION, "content-type": "application/x-www-form-urlencoded" };
  if (idem) headers["idempotency-key"] = idem;
  const r = await fetch(`https://api.stripe.com/v1/${path}${method === "GET" && q ? "?" + q : ""}`, { method, headers, body: method === "GET" ? undefined : q });
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error(`stripe ${method} ${path}: ${j.error && j.error.message}`), { status: r.status });
  return j;
}

// Stripe-Signature: t=<unix>,v1=<hex hmac-sha256 of "t.body">[,v1=...]. Checked with Web Crypto (constant time).
export async function verifySignature(secret, header, raw, now = Date.now() / 1000) {
  if (!secret || !header) return false;
  let t = null; const sigs = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2);
    if (k === "t") t = Number(v); else if (k === "v1" && /^[0-9a-f]{64}$/.test(v || "")) sigs.push(v);
  }
  if (!Number.isFinite(t) || !sigs.length || Math.abs(now - t) > TOLERANCE) return false;
  const key = await crypto.subtle.importKey("raw", enc(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  for (const s of sigs) {
    const bytes = new Uint8Array(s.match(/../g).map((h) => parseInt(h, 16)));
    if (await crypto.subtle.verify("HMAC", key, bytes, enc(`${t}.${raw}`))) return true;
  }
  return false;
}

// The one way an account's plan changes, used by /api/admin/plan and by billing. `by` is {email} or {id}.
// keepReads: when this lowers the limit, reads keep the old allowance until the month ends (a paid plan ending).
export async function setPlan(env, by, plan, seats, keepReads = false) {
  const where = by.id ? "id=?" : "email=?";
  const acct = await env.DB.prepare(`UPDATE accounts SET plan=?, seats=? WHERE ${where} RETURNING *`)
    .bind(plan, seats, by.id || String(by.email || "").toLowerCase()).first();
  if (!acct) return { status: 404, errno: "ENOENT", error: "no such account" };
  const stub = env.DRIVE.get(env.DRIVE.idFromName(acct.drive));
  const r = await stub.op("set_plan", { plan, seats, keepReads }, { internal: true });
  // Team members past the seats (all of them off the Team plan) lose their sessions and keys. Their rows
  // stay, so they get access back when seats are added or the Team plan returns.
  const room = PLANS[plan]?.perSeat ? seats - 1 : 0;
  if (room === 0) await stub.op("member_revoke", { all: true }, { internal: true });
  else for (const m of (await env.DB.prepare("SELECT email FROM members WHERE drive=? ORDER BY added, email LIMIT -1 OFFSET ?").bind(acct.drive, room).all()).results)
    await stub.op("member_revoke", { email: m.email }, { internal: true });
  return r;
}

const priceCache = new Map();
async function priceFor(env, plan) {
  if (priceCache.has(plan)) return priceCache.get(plan);
  const p = (await stripe(env, "GET", "prices", { "lookup_keys[]": LOOKUP[plan], active: true, limit: 1 })).data[0];
  if (!p) throw new Error(`no active Stripe price with lookup key ${LOOKUP[plan]}; run billing/stripe-setup.mjs`);
  priceCache.set(plan, p.id);
  return p.id;
}
let portalConf; // undefined: not looked up yet
async function portalConfig(env) {
  if (portalConf === undefined) {
    const list = (await stripe(env, "GET", "billing_portal/configurations", { active: true, limit: 100 })).data;
    portalConf = (list.find((c) => c.metadata && c.metadata.app === "remotessd") || {}).id || null;
  }
  return portalConf;
}

const billingRow = (env, account) => env.DB.prepare("SELECT * FROM billing WHERE account=?").bind(account).first();
async function saveCustomer(env, account, customer) {
  await env.DB.prepare("INSERT INTO billing(account,customer,updated) VALUES(?,?,?) ON CONFLICT(account) DO UPDATE SET customer=excluded.customer, updated=excluded.updated")
    .bind(account, customer, Date.now()).run();
}

// Reads the subscription back from Stripe and applies it to the account it belongs to.
async function syncSubscription(env, subId, hint = {}) {
  const sub = await stripe(env, "GET", `subscriptions/${subId}`);
  const db = env.DB;
  let account = (sub.metadata && sub.metadata.account) || hint.account;
  if (!account) account = ((await db.prepare("SELECT account FROM billing WHERE customer=?").bind(sub.customer).first()) || {}).account;
  if (!account || !(await db.prepare("SELECT id FROM accounts WHERE id=?").bind(account).first())) return { ignored: "no remoteSSD account for this subscription" };
  const row = await billingRow(env, account);
  // An old subscription that ended must not undo a newer one.
  if (row && row.subscription && row.subscription !== sub.id && !PAID.has(sub.status)) return { ignored: "not the account's current subscription" };
  const item = sub.items.data[0];
  const price = item && item.price;
  const plan = price && (PLAN_OF[price.lookup_key] || (price.metadata && PLANS[price.metadata.plan] && price.metadata.plan));
  const paid = PAID.has(sub.status) && !!plan;
  const newPlan = paid ? plan : "free";
  const seats = paid && PLANS[plan].perSeat ? Math.min(MAX_SEATS, Math.max(1, item.quantity || 1)) : 1;
  const periodEnd = (item && item.current_period_end) || sub.current_period_end || null;
  const cancelling = !!(sub.cancel_at_period_end || sub.cancel_at) && PAID.has(sub.status);
  await db.prepare(`INSERT INTO billing(account,customer,subscription,plan,seats,status,period_end,cancel_at_period_end,payment_failed,updated)
      VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT(account) DO UPDATE SET customer=?2, subscription=?3, plan=?4, seats=?5, status=?6,
      period_end=?7, cancel_at_period_end=?8, payment_failed=CASE WHEN ?6='active' THEN NULL ELSE COALESCE(?9, payment_failed) END, updated=?10`)
    .bind(account, sub.customer, sub.id, newPlan, seats, sub.status, periodEnd, cancelling ? 1 : 0, hint.failed || null, Date.now()).run();
  const r = await setPlan(env, { id: account }, newPlan, seats, true);
  return { account, subscription: sub.id, status: sub.status, plan: newPlan, seats, applied: r.status === 200 };
}

async function webhook(req, env) {
  const raw = await req.text();
  if (!(await verifySignature(env.STRIPE_WEBHOOK_SECRET, req.headers.get("stripe-signature"), raw))) {
    return J({ errno: "EAUTH", error: "bad or missing Stripe signature" }, 400);
  }
  const ev = JSON.parse(raw);
  const db = env.DB;
  if (await db.prepare("SELECT id FROM stripe_events WHERE id=?").bind(ev.id).first()) return J({ received: true, duplicate: true });
  const o = ev.data && ev.data.object || {};
  let result = { ignored: "event type not handled" };
  switch (ev.type) {
    case "checkout.session.completed":
      if (o.mode === "subscription" && o.subscription && o.metadata && o.metadata.app === "remotessd") {
        const account = o.client_reference_id || o.metadata.account;
        if (account && o.customer) await saveCustomer(env, account, o.customer);
        result = await syncSubscription(env, o.subscription, { account });
      } else result = { ignored: "not a remoteSSD subscription checkout" };
      break;
    case "customer.subscription.created": case "customer.subscription.updated": case "customer.subscription.deleted":
      result = await syncSubscription(env, o.id);
      break;
    case "invoice.payment_failed": {
      const sub = o.subscription || (o.parent && o.parent.subscription_details && o.parent.subscription_details.subscription);
      result = sub ? await syncSubscription(env, typeof sub === "string" ? sub : sub.id, { failed: Date.now() }) : { ignored: "invoice has no subscription" };
      break;
    }
  }
  // Recorded only after the plan change was applied: otherwise answer 500, so Stripe sends the event again.
  if (result.applied === false) return J({ errno: "EIO", error: "the plan change was not applied", result }, 500);
  await db.prepare("INSERT OR IGNORE INTO stripe_events(id,type,received) VALUES(?,?,?)").bind(ev.id, ev.type, Date.now()).run();
  if (Math.random() < 0.01) await db.prepare("DELETE FROM stripe_events WHERE received<?").bind(Date.now() - 90 * 86400_000).run();
  console.log(JSON.stringify({ stripeEvent: ev.id, type: ev.type, result }));
  return J({ received: true, result });
}

// `session(req)` returns { acct } for a signed-in person's session key, or { error: Response }.
export async function billingApi(req, env, u, path, session) {
  if (path === "/api/billing/webhook" && req.method === "POST") return webhook(req, env);
  if (path === "/api/billing/done" && req.method === "GET") {
    return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>remoteSSD billing</title><link rel="icon" href="/icon.svg" type="image/svg+xml">
<body style="font:16px system-ui;max-width:32em;margin:3em auto;padding:0 1em"><h1>remoteSSD</h1><p>${u.searchParams.get("ok") ? "Thanks! Your plan is updated in a few seconds." : "No change was made."} You can close this tab.</p>`,
      { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  const s = await session(req);
  if (s.error) return s.error;
  const acct = s.acct;
  const row = await billingRow(env, acct.id);
  const back = env.BILLING_RETURN_URL || `${u.origin}/api/billing/done`;

  if (path === "/api/billing" && req.method === "GET") {
    const lim = limitsFor(env, acct.plan, acct.seats);
    const active = row && row.subscription && PAID.has(row.status);
    return J({ plan: lim.plan, planName: lim.planName, seats: lim.seats, status: (row && row.status) || "none",
      renews: active && !row.cancel_at_period_end ? iso(row.period_end) : null,
      endsAt: active && row.cancel_at_period_end ? iso(row.period_end) : null,
      paymentFailed: row && row.payment_failed ? new Date(row.payment_failed).toISOString() : null,
      limits: { ops: lim.ops, storage: lim.storage }, canManage: !!(row && row.customer) });
  }

  if (path === "/api/billing/checkout" && req.method === "POST") {
    let b = {}; try { b = await req.json(); } catch {}
    const plan = String(b.plan || "");
    if (!LOOKUP[plan]) return J({ errno: "EINVAL", error: "plan must be starter, personal or team" }, 400);
    const seats = PLANS[plan].perSeat ? Number(b.seats == null ? 1 : b.seats) : 1;
    if (!Number.isInteger(seats) || seats < 1 || seats > MAX_SEATS) return J({ errno: "EINVAL", error: `seats must be a whole number from 1 to ${MAX_SEATS}` }, 400);
    if (row && row.subscription && PAID.has(row.status)) {
      return J({ errno: "EEXIST", error: "this account already has a subscription; change the plan or seats in the billing portal (POST /api/billing/portal)" }, 409);
    }
    let customer = row && row.customer;
    if (!customer) {
      const c = { email: acct.email, metadata: { app: "remotessd", account: acct.id } };
      // Tests only: a customer on a Stripe test clock, so renewals can be fast-forwarded.
      if (env.DEV === "1" && b.testClock) c.test_clock = String(b.testClock);
      customer = (await stripe(env, "POST", "customers", c, `remotessd-customer-${acct.id}`)).id;
      await saveCustomer(env, acct.id, customer);
    }
    const meta = { app: "remotessd", account: acct.id, plan };
    const cs = await stripe(env, "POST", "checkout/sessions", {
      mode: "subscription", customer, client_reference_id: acct.id,
      line_items: [{ price: await priceFor(env, plan), quantity: seats }],
      success_url: `${back}${back.includes("?") ? "&" : "?"}ok=1`, cancel_url: back,
      metadata: meta, subscription_data: { metadata: meta },
      managed_payments: env.MANAGED_PAYMENTS === "on" ? undefined : { enabled: false },
    }, `remotessd-checkout-${acct.id}-${plan}-${seats}-${Math.floor(Date.now() / 600_000)}`);
    // One checkout in progress per account: a repeat of the same request (same ten minutes) gets the same
    // session back from Stripe, and any other open session of this customer is expired.
    for (const o of (await stripe(env, "GET", "checkout/sessions", { customer, status: "open", limit: 100 })).data) if (o.id !== cs.id) await stripe(env, "POST", `checkout/sessions/${o.id}/expire`);
    return J({ url: cs.url, id: cs.id, plan, seats });
  }

  if (path === "/api/billing/portal" && req.method === "POST") {
    if (!row || !row.customer) return J({ errno: "ENOENT", error: "no billing account yet; start a plan with POST /api/billing/checkout" }, 404);
    const conf = await portalConfig(env);
    const ps = await stripe(env, "POST", "billing_portal/sessions", { customer: row.customer, return_url: back, configuration: conf || undefined });
    return J({ url: ps.url });
  }
  return J({ errno: "ENOENT", error: "no such API" }, 404);
}
