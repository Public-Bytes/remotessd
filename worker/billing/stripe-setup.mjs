#!/usr/bin/env node
// Creates or updates remoteSSD's Stripe objects. Safe to run again: it finds what exists and changes only that.
// Every object it creates carries metadata app=remotessd. It never touches other objects in the account.
//
//   STRIPE_SECRET_KEY=sk_... node stripe-setup.mjs [--return-url https://remotessd.com/account]
//       products, prices and the customer portal configuration
//   STRIPE_SECRET_KEY=sk_... node stripe-setup.mjs --webhook https://<worker>/api/billing/webhook
//       also registers the webhook endpoint. Prints its signing secret once, when it is created.
//   STRIPE_SECRET_KEY=sk_... node stripe-setup.mjs --delete-webhook https://<worker>/api/billing/webhook
//
// Plans (src/plans.js has the limits): Starter $5/month; Personal $15/month; Team $40 per seat per month, seats = quantity.
// Tax codes: SaaS personal use and SaaS business use. Stripe needs a tax code when Managed Payments or Stripe Tax is on.
// Free has no Stripe object. The Worker finds prices by lookup key, so no price IDs need copying anywhere.
const KEY = process.env.STRIPE_SECRET_KEY;
if (!KEY || !/^(sk|rk)_(test|live)_/.test(KEY)) { console.error("set STRIPE_SECRET_KEY"); process.exit(2); }
const VERSION = "2025-03-31.basil"; // keep in step with src/billing.js
const APP = { app: "remotessd" };
const args = process.argv.slice(2);
const arg = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

export const PLANS = [
  { plan: "starter", product: "remotessd_starter", name: "remoteSSD Starter", lookup: "remotessd_starter_monthly", amount: 500, tax_code: "txcd_10103000",
    description: "100 GB of storage and about 230,000 saves a month (3 million operations)" },
  { plan: "personal", product: "remotessd_personal", name: "remoteSSD Personal", lookup: "remotessd_personal_monthly", amount: 1500, tax_code: "txcd_10103000",
    description: "500 GB of storage and about 750,000 saves a month (10 million operations)" },
  { plan: "team", product: "remotessd_team", name: "remoteSSD Team", lookup: "remotessd_team_seat_monthly", amount: 4000, unit: "seat", tax_code: "txcd_10103001",
    description: "1 TB of storage per seat and about 1.5 million saves a month per seat (20 million operations)" },
];
export const EVENTS = ["checkout.session.completed", "customer.subscription.created", "customer.subscription.updated",
  "customer.subscription.deleted", "invoice.payment_failed"];

function form(v, name, out = []) {
  if (v === undefined || v === null) return out;
  if (typeof v === "object") { for (const [k, x] of Object.entries(v)) form(x, name ? `${name}[${k}]` : k, out); return out; }
  out.push(`${encodeURIComponent(name)}=${encodeURIComponent(v)}`);
  return out;
}
async function S(method, path, params) {
  const q = params ? form(params).join("&") : "";
  const r = await fetch(`https://api.stripe.com/v1/${path}${method === "GET" && q ? "?" + q : ""}`, {
    method, headers: { authorization: `Bearer ${KEY}`, "stripe-version": VERSION, "content-type": "application/x-www-form-urlencoded" },
    body: method === "GET" ? undefined : q,
  });
  const j = await r.json();
  if (!r.ok) { const e = new Error(`${method} ${path}: ${j.error && j.error.message}`); e.status = r.status; e.code = j.error && j.error.code; throw e; }
  return j;
}
const mine = (o) => o.metadata && o.metadata.app === "remotessd";

async function product(p) {
  let prod = null;
  try { prod = await S("GET", `products/${p.product}`); } catch (e) { if (e.status !== 404) throw e; }
  const want = { name: p.name, description: p.description, active: true, metadata: { ...APP, plan: p.plan }, unit_label: p.unit, tax_code: p.tax_code };
  if (!prod) prod = await S("POST", "products", { id: p.product, ...want });
  else if (!mine(prod)) throw new Error(`product ${p.product} exists but is not ours (no metadata app=remotessd); stopping`);
  else if (prod.name !== p.name || prod.description !== p.description || !prod.active || (prod.unit_label || undefined) !== p.unit || prod.tax_code !== p.tax_code)
    prod = await S("POST", `products/${p.product}`, want);
  return prod;
}
async function price(p) {
  const found = (await S("GET", "prices", { "lookup_keys[]": p.lookup, limit: 10 })).data[0];
  const ok = found && found.active && found.product === p.product && found.unit_amount === p.amount && found.currency === "usd" &&
    found.recurring && found.recurring.interval === "month" && found.recurring.usage_type === "licensed";
  if (ok) return { price: found, created: false };
  // Prices can't change amount; a new price takes over the lookup key. The old price keeps billing existing
  // subscriptions until they are moved (see docs/billing.md).
  const pr = await S("POST", "prices", { product: p.product, currency: "usd", unit_amount: p.amount, recurring: { interval: "month" },
    lookup_key: p.lookup, transfer_lookup_key: true, nickname: p.name, metadata: { ...APP, plan: p.plan }, tax_behavior: "unspecified" });
  return { price: pr, created: true, replaced: found ? found.id : null };
}
async function portal(prices, returnUrl) {
  const list = (await S("GET", "billing_portal/configurations", { limit: 100 })).data.filter(mine);
  const products = PLANS.map((p, i) => ({ product: p.product, prices: [prices[i].id],
    adjustable_quantity: p.unit ? { enabled: true, minimum: 1, maximum: 1000 } : { enabled: false } }));
  const body = {
    business_profile: { headline: "remoteSSD: change your plan, seats or card, or cancel" },
    features: {
      customer_update: { enabled: true, allowed_updates: ["email", "address", "tax_id"] },
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      subscription_cancel: { enabled: true, mode: "at_period_end", proration_behavior: "none", cancellation_reason: { enabled: true, options: ["too_expensive", "missing_features", "switched_service", "unused", "other"] } },
      subscription_update: { enabled: true, default_allowed_updates: ["price", "quantity"], proration_behavior: "create_prorations", products },
    },
    default_return_url: returnUrl,
    metadata: APP,
  };
  if (list[0]) return { conf: await S("POST", `billing_portal/configurations/${list[0].id}`, body), created: false };
  return { conf: await S("POST", "billing_portal/configurations", body), created: true };
}
async function webhook(url, del) {
  const all = [];
  for (let after; ;) {
    const page = await S("GET", "webhook_endpoints", { limit: 100, starting_after: after });
    all.push(...page.data);
    if (!page.has_more) break;
    after = page.data[page.data.length - 1].id;
  }
  const hit = all.find((w) => w.url === url && mine(w));
  if (del) {
    if (hit) await S("DELETE", `webhook_endpoints/${hit.id}`);
    return { deleted: hit ? hit.id : null };
  }
  if (hit) {
    await S("POST", `webhook_endpoints/${hit.id}`, { enabled_events: EVENTS, disabled: false });
    return { id: hit.id, created: false, note: "existing endpoint kept; its signing secret is unchanged (Stripe shows it only at creation)" };
  }
  const w = await S("POST", "webhook_endpoints", { url, enabled_events: EVENTS, api_version: VERSION, metadata: APP, description: "remoteSSD billing" });
  return { id: w.id, created: true, secret: w.secret };
}

const live = KEY.includes("_live_");
console.error(`Stripe ${live ? "LIVE" : "test/sandbox"} mode`);
const result = { mode: live ? "live" : "test" };
if (arg("--delete-webhook")) {
  result.webhook = await webhook(arg("--delete-webhook"), true);
} else {
  result.products = [];
  const prices = [];
  for (const p of PLANS) {
    const prod = await product(p);
    const pr = await price(p);
    prices.push(pr.price);
    result.products.push({ plan: p.plan, product: prod.id, price: pr.price.id, lookup_key: p.lookup, amount: pr.price.unit_amount, created: pr.created, replaced: pr.replaced });
  }
  const pc = await portal(prices, arg("--return-url"));
  result.portal = { id: pc.conf.id, created: pc.created };
  if (arg("--webhook")) result.webhook = await webhook(arg("--webhook"), false);
}
console.log(JSON.stringify(result, null, 1));
