// Checkout and portal on a deployment with real Stripe test-mode billing and no dev mode (staging), as a
// rehearsal before a launch. Test-mode keys only.
//   BASE=https://... TEST_KEY=... EMAIL=buyer@example.com STRIPE_SECRET_KEY=sk_test_... STRIPE_PUB_KEY=pk_test_... \
//     node worker/test/test-checkout.mjs
// Signs EMAIL in (TEST_KEY returns the link), opens a Checkout session for Personal and pays it the way the hosted
// page does (payment page API, test card token tok_visa), waits for the real webhook to move the account to
// Personal, opens a portal session, cancels at the period end (the change the portal makes) and checks the
// account keeps Personal until then. Finally cancels the subscription at once, so nothing is left running.
// With SELF_DELETE=1 it ends instead by deleting the account with DELETE /api/account, and checks that the
// Stripe customer is deleted and its subscription cancelled.
const { BASE, TEST_KEY, EMAIL, STRIPE_SECRET_KEY: SK, STRIPE_PUB_KEY: PK } = process.env;
if (!BASE || !TEST_KEY || !EMAIL) { console.error("set BASE, TEST_KEY and EMAIL"); process.exit(2); }
if (!/^(sk|rk)_test_/.test(SK || "") || !/^pk_test_/.test(PK || "")) { console.error("test-mode Stripe keys only"); process.exit(2); }
const VERSION = "2025-03-31.basil";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, m, extra = "") => { console.log(`${c ? "PASS" : "FAIL"} ${m}${extra !== "" ? "  " + extra : ""}`); if (!c) fails++; return c; };

async function api(method, path, key, body) {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", "x-test-key": TEST_KEY, ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, j: await r.json().catch(() => ({})) };
}
function form(v, name, out = []) {
  if (v === undefined || v === null) return out;
  if (typeof v === "object") { for (const [k, x] of Object.entries(v)) form(x, name ? `${name}[${k}]` : k, out); return out; }
  out.push(`${encodeURIComponent(name)}=${encodeURIComponent(v)}`);
  return out;
}
async function S(method, path, params, key = SK) {
  const q = params ? form(params).join("&") : "";
  const r = await fetch(`https://api.stripe.com/v1/${path}${method === "GET" && q ? "?" + q : ""}`, { method,
    headers: { authorization: `Bearer ${key}`, "stripe-version": VERSION, "content-type": "application/x-www-form-urlencoded" }, body: method === "GET" ? undefined : q });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${j.error && j.error.message}`);
  return j;
}
async function until(what, fn, ms = 60_000) {
  const t0 = Date.now(); let v;
  while (Date.now() - t0 < ms) { v = await fn(); if (v.done) return v.v; await sleep(2000); }
  console.log(`  timed out waiting for ${what}`); return v && v.v;
}

const link = (await api("POST", "/api/auth/request", null, { email: EMAIL })).j.testLink;
const session = link && (await api("POST", "/api/auth/verify", null, { token: new URL(link).searchParams.get("token") })).j.session;
if (!ok(!!session, "signed in", EMAIL)) process.exit(1);
let sub = null;
try {
  ok((await api("GET", "/api/billing", session)).j.plan === "free", "starts on Free");
  const co = await api("POST", "/api/billing/checkout", session, { plan: "personal", seats: 1 });
  ok(co.status === 200 && /^https:\/\/checkout\.stripe\.com\//.test(co.j.url || ""), "checkout session created", co.status);
  const page = await fetch(co.j.url);
  ok(page.status === 200, "Checkout page loads", page.status);
  const cs = (co.j.url.match(/(cs_test_[A-Za-z0-9]+)/) || [])[1];
  const init = await S("POST", `payment_pages/${cs}/init`, { eid: "NA", browser_locale: "en-US" }, PK);
  ok(init.total_summary && init.total_summary.due === 1500, "Checkout asks for $15.00", init.total_summary && init.total_summary.due);
  const paid = await S("POST", `payment_pages/${cs}/confirm`, { eid: "NA", init_checksum: init.init_checksum, expected_amount: init.total_summary.due,
    expected_payment_method_type: "card", payment_method_data: { type: "card", card: { token: "tok_visa" },
      billing_details: { name: "Test Buyer", email: EMAIL, address: { country: "US", postal_code: "94107" } } } }, PK);
  ok(paid.status === "complete" || paid.state === "succeeded" || !!paid.session_id || !!paid.id, "paid with the 4242 test card");

  const b = await until("plan personal", async () => { const v = (await api("GET", "/api/billing", session)).j; return { done: v.plan === "personal", v }; });
  ok(b.plan === "personal" && b.status === "active", "the webhook moved the account to Personal", `${b.plan} ${b.status}`);
  const u = (await api("GET", "/api/usage", session)).j;
  ok(u.plan === "personal" && u.opsLimit > 1_000_000, "usage limits follow the plan", `${u.plan} ${u.opsLimit}`);
  ok((await api("POST", "/api/billing/checkout", session, { plan: "personal" })).status === 409, "a second checkout is refused while subscribed");

  const portal = await api("POST", "/api/billing/portal", session);
  ok(portal.status === 200 && /^https:\/\/billing\.stripe\.com\//.test(portal.j.url || ""), "portal session created", portal.status);
  ok((await fetch(portal.j.url)).status === 200, "portal page loads");
  sub = (await S("GET", "subscriptions", { "customer": (await S("GET", `checkout/sessions/${cs}`)).customer, status: "all", limit: 1 })).data[0];
  await S("POST", `subscriptions/${sub.id}`, { cancel_at_period_end: true });
  const c = await until("endsAt", async () => { const v = (await api("GET", "/api/billing", session)).j; return { done: !!v.endsAt, v }; });
  ok(c.plan === "personal" && !!c.endsAt, "cancel at period end (as in the portal): Personal kept until then", `endsAt ${c.endsAt}`);
} catch (e) {
  ok(false, "flow finished", String(e.message || e));
} finally {
  if (sub && process.env.SELF_DELETE === "1") {
    const d = await api("DELETE", "/api/account", session, { confirm: EMAIL.toUpperCase() });
    ok(d.status === 202 && d.j.stripeCustomer === "deleted", "DELETE /api/account deleted the Stripe customer first", JSON.stringify(d.j));
    const cust = await S("GET", `customers/${sub.customer}`).catch((e) => ({ error: String(e.message) }));
    ok(cust.deleted === true, "the Stripe customer is gone", JSON.stringify(cust).slice(0, 120));
    const s2 = await S("GET", `subscriptions/${sub.id}`).catch(() => null);
    ok(s2 && s2.status === "canceled", "its subscription is cancelled", s2 && s2.status);
    ok((await api("GET", "/api/me", session)).status >= 401, "the session stops working");
    sub = null;
  } else if (sub) {
    await S("DELETE", `subscriptions/${sub.id}`).catch(() => {});
    const f = await until("plan free", async () => { const v = (await api("GET", "/api/billing", session)).j; return { done: v.plan === "free", v }; });
    ok(f && f.plan === "free", "subscription ended: back on Free", f && f.plan);
  }
  if (process.env.SELF_DELETE !== "1") await api("POST", "/api/auth/logout", session);
}
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
