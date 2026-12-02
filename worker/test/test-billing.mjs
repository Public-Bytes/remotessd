// Billing tests against a deployed remoteSSD Worker in dev mode, with the Stripe sandbox (test mode keys only).
// Usage: BASE=https://... TEST_KEY=... ADMIN_KEY=... STRIPE_SECRET_KEY=sk_test_... STRIPE_PUB_KEY=pk_test_... \
//        WEBHOOK_SECRET=whsec_... node worker/test/test-billing.mjs [all|<test> ...]
// Sign-in links come back in the answer with the Worker's TEST_KEY (x-test-key). Without TEST_KEY they are read
// from the Worker log instead (`wrangler tail --format json > $TAIL`), as in test-accounts.mjs.
//
// No browser: Checkout is completed the way Checkout's own page does it, through Stripe's payment page API
// (POST /v1/payment_pages/<session>/init and /confirm with the publishable key) using Stripe's test card tokens
// (tok_visa = 4242 4242 4242 4242, tok_chargeCustomerFail = 4000 0000 0000 0341). This is test-mode only.
// Each customer sits on a Stripe test clock, so renewals and period ends are reached by advancing the clock.
// Plan changes the portal would make are made with the same subscription update by API.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHmac } from "node:crypto";

const { BASE, TAIL, TEST_KEY, ADMIN_KEY: ADMIN, STRIPE_SECRET_KEY: SK, STRIPE_PUB_KEY: PK, WEBHOOK_SECRET: WHSEC } = process.env;
if (!/^sk_test_/.test(SK || "") || !/^pk_test_/.test(PK || "")) { console.error("test-mode Stripe keys only"); process.exit(2); }
const STATE = process.env.STATE || "billing-test-state.json";
const VERSION = "2025-03-31.basil";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, m, extra) => { console.log(`${c ? "ok  " : "FAIL"} ${m}${extra !== undefined ? "  " + JSON.stringify(extra) : ""}`); if (!c) fails++; return c; };
const run = Date.now().toString(36);
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { clocks: [] };
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 1));

async function http(method, path, { key, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (key) h.authorization = "Bearer " + key;
  if (body !== undefined && !raw) h["content-type"] = "application/json";
  const r = await fetch(BASE + path, { method, headers: h, body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, j, t };
}
const d = (key, op, q = {}, init = {}) => http(init.method || "GET", `/d/-/${op}?` + new URLSearchParams(q), { key, ...init });
const write = (key, path, data) => d(key, "write", { path }, { method: "POST", body: data, raw: true });
const read = (key, path) => d(key, "read", { path });
const billing = async (s) => (await http("GET", "/api/billing", { key: s })).j;
const usage = async (s) => (await http("GET", "/api/usage", { key: s })).j;

function form(v, name, out = []) {
  if (v === undefined || v === null) return out;
  if (typeof v === "object") { for (const [k, x] of Object.entries(v)) form(x, name ? `${name}[${k}]` : k, out); return out; }
  out.push(`${encodeURIComponent(name)}=${encodeURIComponent(v)}`); return out;
}
async function S(method, path, params, key = SK) {
  const q = form({ ...(params || {}), ...(key === PK ? { key: PK } : {}) }).join("&");
  const headers = { "stripe-version": VERSION, "content-type": "application/x-www-form-urlencoded" };
  if (key === SK) headers.authorization = `Bearer ${SK}`;
  const r = await fetch(`https://api.stripe.com/v1/${path}${method === "GET" && q ? "?" + q : ""}`, { method, headers, body: method === "GET" ? undefined : q });
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error(`${method} ${path}: ${j.error && j.error.message}`), { stripe: j.error });
  return j;
}

// Sign-in through the emailed link (read from the Worker log).
async function signIn(email) {
  const r = await http("POST", "/api/auth/request", { body: { email }, headers: TEST_KEY ? { "x-test-key": TEST_KEY } : {} });
  if (r.status !== 200) throw new Error("link request failed " + r.t);
  let token = r.j.testLink ? new URL(r.j.testLink).searchParams.get("token") : null;
  for (let i = 0; i < 40 && !token; i++) {
    const lines = existsSync(TAIL) ? readFileSync(TAIL, "utf8") : "";
    const re = new RegExp(`"to\\\\?":\\\\?"${email.replace(/[.+]/g, "\\$&")}[\\s\\S]*?token=([A-Za-z0-9_-]{43})`, "g");
    const all = [...lines.matchAll(re)].map((m) => m[1]);
    token = all[all.length - 1];
    if (!token) await sleep(1500);
  }
  if (!token) throw new Error("no sign-in link in the log for " + email);
  const v = await http("POST", "/api/auth/verify", { body: { token } });
  ok(!!(v.j && v.j.session), `signed in ${email}`);
  return { ...v.j, email };
}
async function waitFor(what, fn, ms = 90_000) {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < ms) { last = await fn(); if (last && last.done) return { ...last, secs: Math.round((Date.now() - t0) / 1000) }; await sleep(2000); }
  console.log(`  timed out waiting for ${what}; last: ${JSON.stringify(last && last.v)}`);
  return null;
}
const waitBilling = (s, what, pred, ms) => waitFor(what, async () => { const v = await billing(s); return { done: pred(v), v }; }, ms);

async function newClock(name) {
  const c = await S("POST", "test_helpers/test_clocks", { frozen_time: Math.floor(Date.now() / 1000), name: `remotessd-${name}-${run}` });
  state.clocks.push(c.id); save();
  return c.id;
}
async function advance(clock, to) {
  await S("POST", `test_helpers/test_clocks/${clock}/advance`, { frozen_time: to });
  const r = await waitFor("test clock", async () => { const c = await S("GET", `test_helpers/test_clocks/${clock}`); return { done: c.status === "ready", v: c.status }; }, 180_000);
  ok(!!r, `test clock advanced to ${new Date(to * 1000).toISOString()}`);
}
// Fills in and submits a Checkout page as the hosted page does, with a Stripe test card token.
async function payCheckout(cs, cardToken) {
  const init = await S("POST", `payment_pages/${cs}/init`, { eid: "NA", browser_locale: "en-US" }, PK);
  return S("POST", `payment_pages/${cs}/confirm`, {
    eid: "NA", init_checksum: init.init_checksum, expected_amount: init.total_summary.due, expected_payment_method_type: "card",
    payment_method_data: { type: "card", card: { token: cardToken },
      billing_details: { name: "Test Person", email: "test@example.com", address: { country: "US", postal_code: "94107" } } },
  }, PK);
}
const sign = (body, secret = WHSEC, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
const postHook = (body, sig) => http("POST", "/api/billing/webhook", { body, raw: true, headers: { "content-type": "application/json", ...(sig ? { "stripe-signature": sig } : {}) } });
const subOf = async (s) => { const c = (await S("GET", "subscriptions", { customer: s, status: "all", limit: 3 })).data; return c[0]; };

const tests = {
  // Checkout for Personal with 4242, the webhook upgrades the plan, the limits follow.
  async checkout() {
    const a = await signIn(`bill-a-${run}@example.com`);
    state.a = a; save();
    let b = await billing(a.session);
    ok(b.plan === "free" && b.status === "none" && b.limits.ops === 1_000_000, "a new account is on Free", b);
    ok((await http("POST", "/api/billing/checkout", { body: { plan: "personal" } })).status === 401, "checkout without a key: refused");
    const ak = (await http("POST", "/api/keys", { key: a.session, body: { name: "agent" } })).j.key;
    ok((await http("POST", "/api/billing/checkout", { key: ak, body: { plan: "personal" } })).status === 403, "checkout with an agent key: refused");
    ok((await http("POST", "/api/billing/portal", { key: a.session })).status === 404, "portal before any checkout: 404");
    ok((await http("POST", "/api/billing/checkout", { key: a.session, body: { plan: "gold" } })).status === 400, "unknown plan: refused");
    ok((await http("POST", "/api/billing/checkout", { key: a.session, body: { plan: "team", seats: 0 } })).status === 400, "0 seats: refused");
    await write(a.session, "/kept.txt", "data written on Free\n");

    const clock = await newClock("a");
    const co = await http("POST", "/api/billing/checkout", { key: a.session, body: { plan: "personal", testClock: clock } });
    ok(co.status === 200 && /^https:\/\/checkout\.stripe\.com\//.test(co.j.url), "checkout returns a Stripe Checkout URL", { id: co.j && co.j.id });
    const cs = await S("GET", `checkout/sessions/${co.j.id}`, { "expand[]": "line_items" });
    const li = cs.line_items.data[0];
    ok(cs.mode === "subscription" && li.price.lookup_key === "remotessd_personal_monthly" && li.amount_total === 1500 && li.quantity === 1 &&
      cs.client_reference_id === a.account.id && cs.metadata.app === "remotessd",
      "the session is a $15/month Personal subscription tagged app=remotessd", { mode: cs.mode, amount: li.amount_total, lookup: li.price.lookup_key });
    const paid = await payCheckout(co.j.id, "tok_visa");
    ok(paid.status === "complete" && paid.payment_status === "paid", "paid with test card 4242 4242 4242 4242", { status: paid.status, payment: paid.payment_status });
    const w = await waitBilling(a.session, "plan personal", (v) => v.plan === "personal" && v.status === "active");
    ok(!!w, `webhook moved the account to Personal (${w && w.secs}s)`, w && w.v);
    ok(w && w.v.renews && Math.abs(Date.parse(w.v.renews) - Date.now() - 30 * 86400_000) < 3 * 86400_000, "next renewal is in about a month", w && w.v.renews);
    const u = await usage(a.session);
    ok(u.opsLimit === 10_000_000 && u.storageLimit === 500e9 && u.plan === "personal", "the drive's limits are now 10M operations and 500 GB", { ops: u.opsLimit, storage: u.storageLimit });
    const c = (await S("GET", `customers/${cs.customer}`));
    ok(c.metadata.app === "remotessd" && c.metadata.account, "the Stripe customer carries app=remotessd and the account ID");
    const again = await http("POST", "/api/billing/checkout", { key: a.session, body: { plan: "team", seats: 2 } });
    ok(again.status === 409, "a second checkout while subscribed is refused (use the portal)", again.j);
    const p = await http("POST", "/api/billing/portal", { key: a.session });
    ok(p.status === 200 && /^https:\/\/billing\.stripe\.com\//.test(p.j.url), "portal returns a Stripe customer portal URL");
    state.a.clock = clock; state.a.customer = cs.customer; save();
  },

  // Personal -> Team with 3 seats -> 5 seats, as the portal would do it.
  async seats() {
    const a = state.a;
    const sub = await subOf(a.customer);
    const team = (await S("GET", "prices", { "lookup_keys[]": "remotessd_team_seat_monthly" })).data[0];
    await S("POST", `subscriptions/${sub.id}`, { items: [{ id: sub.items.data[0].id, price: team.id, quantity: 3 }], proration_behavior: "create_prorations" });
    let w = await waitBilling(a.session, "team x3", (v) => v.plan === "team" && v.seats === 3);
    ok(!!w, `switched to Team with 3 seats (${w && w.secs}s)`, w && { plan: w.v.plan, seats: w.v.seats, limits: w.v.limits });
    ok(w && w.v.limits.ops === 60_000_000 && w.v.limits.storage === 3e12, "limits are 3 x 20M operations and 3 x 1 TB");
    await S("POST", `subscriptions/${sub.id}`, { items: [{ id: sub.items.data[0].id, quantity: 5 }] });
    w = await waitBilling(a.session, "team x5", (v) => v.seats === 5);
    ok(!!w, `seats changed to 5 (${w && w.secs}s)`, w && w.v.limits);
    const u = await usage(a.session);
    ok(u.opsLimit === 100_000_000 && u.seats === 5, "the drive enforces 100M operations for 5 seats", { ops: u.opsLimit });
    state.a.sub = sub.id; save();
  },

  // A replayed event changes nothing; forged or stale signatures are refused.
  async replay() {
    const a = state.a;
    const evs = (await S("GET", "events", { type: "customer.subscription.updated", limit: 20 })).data.filter((e) => e.data.object.id === a.sub);
    const latest = evs[0], older = evs.find((e) => e.data.object.items.data[0].quantity === 3);
    const before = await billing(a.session);
    const body = JSON.stringify(latest);
    const r = await postHook(body, sign(body));
    ok(r.status === 200 && r.j.duplicate === true, "the same event sent again is recognised as already processed", r.j);
    // An old event (3 seats) under a new ID, validly signed: the Worker re-reads the subscription, so nothing goes back.
    const old = JSON.stringify({ ...older, id: `evt_replaytest_${run}` });
    const r2 = await postHook(old, sign(old));
    ok(r2.status === 200 && r2.j.result && r2.j.result.seats === 5, "an out-of-date event is applied from Stripe's current state: still 5 seats", r2.j.result);
    // Forged: a "deleted" event signed with the wrong secret, with no signature, and with a 10-minute-old timestamp.
    const forged = JSON.stringify({ id: `evt_forged_${run}`, type: "customer.subscription.deleted", data: { object: { ...latest.data.object, status: "canceled" } } });
    const f1 = await postHook(forged, sign(forged, "whsec_wrong"));
    const f2 = await postHook(forged);
    const f3 = await postHook(forged, sign(forged, WHSEC, Math.floor(Date.now() / 1000) - 600));
    const f4 = await postHook(forged + " ", sign(forged));
    ok(f1.status === 400 && f2.status === 400 && f3.status === 400 && f4.status === 400, "forged signature, missing signature, stale timestamp and altered body: all refused", [f1.status, f2.status, f3.status, f4.status]);
    const after = await billing(a.session);
    ok(after.plan === before.plan && after.seats === before.seats && after.status === before.status, "the plan is unchanged after replays and forgeries", { plan: after.plan, seats: after.seats });
  },

  // Cancel (at period end, as the portal does), then reach the period end: back to Free; data stays readable.
  async cancel() {
    const a = state.a;
    await write(a.session, "/team-notes.txt", "written on Team\n");
    const sub = await S("POST", `subscriptions/${a.sub}`, { cancel_at_period_end: true });
    let w = await waitBilling(a.session, "cancel scheduled", (v) => v.endsAt && v.plan === "team");
    ok(!!w, "cancelled: the plan stays Team until the period end", w && { plan: w.v.plan, endsAt: w.v.endsAt, renews: w.v.renews });
    const end = sub.items.data[0].current_period_end;
    await advance(a.clock, end + 3600);
    w = await waitBilling(a.session, "fallback to free", (v) => v.plan === "free", 120_000);
    ok(!!w, `at the period end the account fell back to Free (${w && w.secs}s)`, w && { plan: w.v.plan, seats: w.v.seats, status: w.v.status, limits: w.v.limits });
    const u = await usage(a.session);
    ok(u.opsLimit === 1_000_000 && u.storageLimit === 10e9, "Free limits apply again", { ops: u.opsLimit, storage: u.storageLimit, readOpsThisMonth: u.readOpsLimit });
    ok((await read(a.session, "/team-notes.txt")).t === "written on Team\n" && (await read(a.session, "/kept.txt")).status === 200, "files written while paid are still readable");
    const co = await http("POST", "/api/billing/checkout", { key: a.session, body: { plan: "personal" } });
    ok(co.status === 200, "a new checkout is possible after the subscription ended");
  },

  // Over the Free limits after falling back: reads still work, only new writes are refused.
  // Uses the dev-only "tiny" plan (200 operations, 100 KB) through the same set-plan path the webhook uses.
  async overlimit() {
    const b = await signIn(`bill-b-${run}@example.com`);
    // keepReads: true is what the webhook passes when a paid plan ends.
    const adm = (plan) => http("POST", "/api/admin/plan", { headers: { "x-admin-key": ADMIN }, body: { email: b.email, plan, keepReads: true } });
    await adm("personal");
    const big = "x".repeat(60_000);
    ok((await write(b.session, "/a.bin", big)).status === 200 && (await write(b.session, "/b.bin", big)).status === 200, "on Personal: wrote 120 KB");
    await adm("tiny");
    ok((await read(b.session, "/a.bin")).t === big, "after the drop to a 100 KB plan: existing data reads fine");
    const w1 = await write(b.session, "/c.txt", "new");
    ok(w1.status === 507 && w1.j.errno === "ENOSPC", "a new write is refused: over storage", w1.j);
    ok((await d(b.session, "rm", { path: "/b.bin" }, { method: "POST" })).status === 200, "deleting to get back under the limit is allowed");
    for (let i = 0; i < 300 && (await usage(b.session)).ops <= (await usage(b.session)).opsLimit; i += 10) for (let j = 0; j < 10; j++) await d(b.session, "stat", { path: "/a.bin" });
    const u = await usage(b.session);
    const r = await read(b.session, "/a.bin");
    ok(u.ops > u.opsLimit && r.status === 200, "past the tiny plan's operation limit this month, reads still work (the old plan's allowance)", { ops: u.ops, opsLimit: u.opsLimit, readOpsLimit: u.readOpsLimit });
    const w2 = await write(b.session, "/d.txt", "new");
    ok(w2.status === 429 && w2.j.errno === "EQUOTA" && /Reading existing files still works/.test(w2.j.error), "a write past the limit is refused with EQUOTA, saying reads still work", w2.j.error);
    await adm("free");
  },

  // Failed payments: 0341 at Checkout is declined; a failed renewal marks past_due and keeps the plan, then
  // Stripe ends the subscription after its retries and the account falls back to Free.
  async failed() {
    const c = await signIn(`bill-c-${run}@example.com`);
    state.c = c; save();
    const clock = await newClock("c");
    const co = await http("POST", "/api/billing/checkout", { key: c.session, body: { plan: "team", seats: 2, testClock: clock } });
    let declined = null;
    try { await payCheckout(co.j.id, "tok_chargeCustomerFail"); } catch (e) { declined = e.stripe; }
    ok(!!declined, "Checkout with 4000 0000 0000 0341 is declined", declined && (declined.decline_code || declined.code || declined.message));
    await sleep(5000);
    ok((await billing(c.session)).plan === "free", "after the declined checkout the account is still Free");
    const co2 = await http("POST", "/api/billing/checkout", { key: c.session, body: { plan: "team", seats: 2 } });
    const paid = await payCheckout(co2.j.id, "tok_visa");
    ok(paid.status === "complete", "a second checkout with 4242 succeeds");
    let w = await waitBilling(c.session, "team x2", (v) => v.plan === "team" && v.seats === 2);
    ok(!!w, "Team with 2 seats is active", w && w.v.limits);
    const cs = await S("GET", `checkout/sessions/${co2.j.id}`);
    // Switch the card on file to 0341 (attaches fine, charges fail).
    const pm = await S("POST", "payment_methods", { type: "card", card: { token: "tok_chargeCustomerFail" } });
    await S("POST", `payment_methods/${pm.id}/attach`, { customer: cs.customer });
    await S("POST", `customers/${cs.customer}`, { invoice_settings: { default_payment_method: pm.id } });
    await S("POST", `subscriptions/${cs.subscription}`, { default_payment_method: pm.id });
    const sub = await S("GET", `subscriptions/${cs.subscription}`);
    await advance(clock, sub.items.data[0].current_period_end + 3600);
    w = await waitBilling(c.session, "past_due", (v) => v.status === "past_due" && v.paymentFailed, 120_000);
    ok(!!w && w.v.plan === "team", "the renewal failed: status past_due, payment failure recorded, plan kept while Stripe retries", w && { plan: w.v.plan, status: w.v.status, paymentFailed: w.v.paymentFailed });
    // Run out Stripe's retry schedule (the sandbox default is up to 8 retries within 2 weeks, then cancel).
    let t = sub.items.data[0].current_period_end + 3600;
    let end = null;
    for (const days of [8, 8, 8]) {
      t += days * 86400;
      await advance(clock, t);
      end = await waitBilling(c.session, "fallback", (v) => v.plan === "free", 30_000);
      if (end) break;
    }
    const s2 = await S("GET", `subscriptions/${cs.subscription}`);
    ok(!!end, "after the retries ran out the account fell back to Free", { stripeStatus: s2.status, billing: end && { plan: end.v.plan, status: end.v.status } });
  },

  // Stripe's own record of deliveries to our endpoint.
  async deliveries() {
    const types0 = ["checkout.session.completed", "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted", "invoice.payment_failed"];
    await sleep(15_000); // let the last deliveries land
    const mine = [];
    for (let after, i = 0; i < 20; i++) {
      const page = await S("GET", "events", { limit: 100, starting_after: after, "types[]": undefined });
      mine.push(...page.data.filter((e) => types0.includes(e.type)));
      if (!page.has_more) break;
      after = page.data[page.data.length - 1].id;
    }
    const pending = mine.filter((e) => e.pending_webhooks > 0);
    const types = {}; for (const e of mine) types[e.type] = (types[e.type] || 0) + 1;
    ok(pending.length === 0, `Stripe shows every handled event delivered (${mine.length} events)`, { types, pending: pending.map((e) => e.id) });
  },

  async cleanup() {
    for (const c of state.clocks) { try { await S("DELETE", `test_helpers/test_clocks/${c}`); console.log("deleted test clock " + c); } catch (e) { console.log("clock " + c + ": " + e.message); } }
    state.clocks = []; save();
  },
};

const want = process.argv.slice(2);
const order = want.length && want[0] !== "all" ? want : ["checkout", "seats", "replay", "cancel", "overlimit", "failed", "deliveries"];
for (const t of order) {
  console.log(`--- ${t}`);
  try { await tests[t](); } catch (e) { ok(false, `${t} threw: ${e.message}`); }
}
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
