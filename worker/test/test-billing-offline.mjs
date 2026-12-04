// The Stripe webhook and checkout, with a fake Stripe (fetch) and a fake D1: a plan change that was not applied
// is not recorded as processed (the webhook answers 500, so Stripe sends it again), and a checkout keeps one
// open session per customer.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { billingApi } from "../src/billing.js";

const SECRET = "whsec_test";
const events = new Set(), calls = [];
let setPlanStatus = 404; // what the drive answers to the plan change
const env = {
  STRIPE_SECRET_KEY: "sk_test", STRIPE_WEBHOOK_SECRET: SECRET,
  DB: { prepare(sql) {
    return { bind() { return {
      first: async () => (/stripe_events/.test(sql) ? (events.has(arguments[0]) ? { id: 1 } : null) : /FROM accounts/.test(sql) ? { id: "a1" } : /UPDATE accounts/.test(sql) ? { drive: "d1" } : null),
      run: async () => { if (/INSERT OR IGNORE INTO stripe_events/.test(sql)) events.add("recorded"); return {}; },
    }; } };
  } },
  DRIVE: { idFromName: (n) => n, get: () => ({ op: async () => ({ status: setPlanStatus }) }) },
};
const sub = { id: "sub_1", customer: "cus_1", status: "active", metadata: { account: "a1" }, items: { data: [{ price: { lookup_key: "remotessd_personal_monthly" }, quantity: 1 }] } };
globalThis.fetch = async (url, init) => {
  const u = new URL(url), path = u.pathname.replace("/v1/", ""), method = init.method || "GET";
  calls.push({ method, path, idem: init.headers["idempotency-key"] });
  const data = (j) => new Response(JSON.stringify(j), { status: 200 });
  if (path === "subscriptions/sub_1") return data(sub);
  if (path === "prices") return data({ data: [{ id: "price_1" }] });
  if (path === "checkout/sessions" && method === "POST") return data({ id: "cs_new", url: "https://checkout.stripe.com/x" });
  if (path === "checkout/sessions") return data({ data: [{ id: "cs_old" }, { id: "cs_new" }] });
  return data({});
};

const hook = async (id) => {
  const raw = JSON.stringify({ id, type: "customer.subscription.updated", data: { object: { id: "sub_1" } } });
  const t = Math.floor(Date.now() / 1000);
  const sig = `t=${t},v1=${createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex")}`;
  return billingApi(new Request("https://x/api/billing/webhook", { method: "POST", body: raw, headers: { "stripe-signature": sig } }), env, new URL("https://x/api/billing/webhook"), "/api/billing/webhook");
};

let r = await hook("evt_1");
assert.equal(r.status, 500, "an event whose plan change failed answers 500");
assert.equal(events.size, 0, "and is not recorded as processed");
setPlanStatus = 200;
r = await hook("evt_1");
assert.equal(r.status, 200, "the retry is applied");
assert.equal(events.size, 1, "and recorded");
console.log("PASS a webhook event is recorded only when its plan change was applied");

const session = async () => ({ acct: { id: "a1", email: "a@example.com", plan: "free", seats: 1 } });
env.DB.prepare = ((orig) => (sql) => (/FROM billing/.test(sql) ? { bind: () => ({ first: async () => ({ customer: "cus_1" }) }) } : orig(sql)))(env.DB.prepare);
calls.length = 0;
const co = await billingApi(new Request("https://x/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "personal" }) }), env, new URL("https://x/api/billing/checkout"), "/api/billing/checkout", session);
assert.equal(co.status, 200);
const made = calls.find((c) => c.method === "POST" && c.path === "checkout/sessions");
assert.match(made.idem, /^remotessd-checkout-a1-personal-1-\d+$/, "a repeated request reuses one Stripe session");
assert.ok(calls.some((c) => c.path === "checkout/sessions/cs_old/expire"), "another open session of the customer is expired");
assert.ok(!calls.some((c) => c.path === "checkout/sessions/cs_new/expire"), "the new session stays open");
console.log("PASS a checkout keeps one open session per customer");
