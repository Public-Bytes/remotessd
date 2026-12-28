// remoteSSD Worker with accounts. It wraps the drive Worker in drive.js:
// - /api/billing/...   paid plans with Stripe (src/billing.js)
// - /api/...           sign-in by email link, keys, usage (accounts in D1, keys and usage in each drive's Durable Object)
// - /d/<drive>/<op>    drive operations. Needs `Authorization: Bearer <key>`. The key names its drive, so
//                      <drive> may also be "-". In dev mode (DEV=1) the old `x-key: <KEY>` still works.
// The Worker hashes the key and hands { h, op, method } to the drive's Durable Object, which checks the key,
// its folder, read-only flag and expiry, and counts the operation, all in the one call the drive already makes.
import driveWorker from "./drive.js";
import { e2eeState, forgetState, knownState, proxyRequest } from "./e2ee-proxy.js";
import { badKey, badKeyBlock } from "./badkey.js";
import { AccountDrive, sha, safeEq, testKeyOk, READ_OPS } from "./account-drive.js";
import { codeEmail } from "./code-email.js";
import { sendEmail, brandEmail, emailGuard, oauthGuard, refusal, sendFailure, isBusyError, busyAnswer } from "./email.js";
import { planFor } from "./plans.js";
import { billingApi, setPlan } from "./billing.js";
import { signIn, hintFor, drivesOf } from "./signin.js";
import { oauthSignIn, signInLinks } from "./oauth.js";
import { joinApi, joinTxt, publicUrl } from "./join.js";
import { PLANS } from "./plans.js";
import { releases } from "./releases.js";
import { card } from "./page.js";

export { hintFor };

export { AccountDrive as RemotessdDrive };
export { CloneJob as RemotessdClone } from "./clone.js";

const LINK_TTL = 15 * 60 * 1000;
const TOKEN_RE = /^rssd_([0-9a-f]{20})_([A-Za-z0-9_-]{43})$/;
const EMAIL_RE = /^[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}$/;
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const b64url = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const J = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const API_VERSION = 1;
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" };
// The web app's build id, written by its build into dist/build.json and served from the static assets.
async function buildId(env, u) {
  if (!env.ASSETS) return null;
  try { return (await (await env.ASSETS.fetch(new Request(u.origin + "/build.json"))).json()).build || null; } catch { return null; }
}
const out = (r) => { const { status, ...rest } = r; return J(rest, status || 200); };
const bearer = (req) => ((req.headers.get("authorization") || "").match(/^Bearer\s+(\S+)$/i) || [])[1] || null;
// Drives over their monthly limit whose clients keep sending (20 refusals in a minute in this isolate):
// refused here for a minute without waking the drive. all: reads are over too, else only writes.
const OVER_LIMIT = new Map();
let INNER = null; // per-isolate secret that tells drive.js a request was already authorised here

const stubFor = (env, drive, opts) => env.DRIVE.get(env.DRIVE.idFromName(drive), opts);
const keyStub = async (env, token) => {
  const m = TOKEN_RE.exec(token || "");
  return m ? { drive: m[1], stub: stubFor(env, m[1]), auth: { h: await sha(token) } } : null;
};

// Emails a one-time sign-in link (15 minutes). next: another service's sign-in page to open instead.
// then "delete": a confirmation for deleting the account; the link signs in afresh and opens the
// web app's delete dialog, since deleting needs a recent sign-in (DELETE /api/account in src/ops.js).
async function emailLink(env, req, u, email, { next = null, then = null, captcha = null, useCode = false } = {}) {
  const db = env.DB, now = Date.now();
  const recent = await db.prepare("SELECT COUNT(*) AS n, MIN(created) AS first FROM links WHERE email=? AND new_addr<2 AND created>?").bind(email, now - 3600_000).first();
  if (recent.n >= 5) {
    const wait = Math.max(60, Math.ceil((recent.first + 3600_000 - now) / 1000));
    return refusal({ status: 429, errno: "ERATE", error: `too many sign-in links for this address; try again in about ${Math.ceil(wait / 60)} minutes`, retry_after: wait });
  }
  const g = await emailGuard(env, req, email, "links", { captcha, needCaptcha: true });
  if (g.status) return refusal(g);
  const token = b64url(rand(32)), hash = await sha(token);
  // Expired links are removed by the cron (purgeExpired in src/ops.js), not here, to keep sign-in light.
  if (useCode) {
    // Rejection sampling keeps every six-digit string equally likely.
    let value;
    do { value = crypto.getRandomValues(new Uint32Array(1))[0]; } while (value >= 4294000000);
    const code = String(value % 1000000).padStart(6, "0");
    await db.prepare("INSERT INTO links(hash,email,expires,used,created,new_addr,ip_hash,code_hash) VALUES(?,?,?,0,?,?,?,?)").bind(hash, email, now + LINK_TTL, now, g.isNew ? 1 : 0, g.ipHash, await sha(token + ":" + code)).run();
    const result = { ok: true, challenge: token, expiresIn: LINK_TTL / 1000 };
    if (await testKeyOk(env, req)) return J({ ...result, testCode: code });
    try {
      await sendEmail(env, { to: email, ...codeEmail(code) });
    } catch (e) {
      await db.prepare("DELETE FROM links WHERE hash=?").bind(hash).run();
      const failure = sendFailure(e);
      if (failure) return refusal(failure);
      throw e;
    }
    return J(result);
  }
  await db.prepare("INSERT INTO links(hash,email,expires,used,created,new_addr,ip_hash) VALUES(?,?,?,0,?,?,?)").bind(hash, email, now + LINK_TTL, now, g.isNew ? 1 : 0, g.ipHash).run();
  if (next) next.searchParams.set("token", token);
  const link = next ? next.toString() : `${env.LINK_BASE || u.origin + "/signin"}?token=${token}${then ? "&then=" + then : ""}`;
  const what = next ? "Sign in to remoteSSD to finish connecting an app to your drive"
    : then === "delete" ? "Confirm that you want to delete your remoteSSD account" : "Sign in to remoteSSD";
  // Automated tests: with the TEST_KEY secret in x-test-key, the link comes back in the answer and no email is sent.
  if (await testKeyOk(env, req)) return J({ ok: true, expiresIn: LINK_TTL / 1000, testLink: link });
  const del = then === "delete";
  try { await sendEmail(env, {
    to: email, subject: del ? "Confirm deleting your remoteSSD account" : "Your remoteSSD sign-in link",
    text: `${what}:\n\n${link}\n\nThis link works once and expires in 15 minutes. ${del ? "It signs you in and asks once more before anything is deleted. If you didn't ask for it, ignore this email and consider signing out other sessions." : "If you didn't ask for it, ignore this email."}\n`,
    html: brandEmail({ intro: del ? `${what}. The link signs you in as <b>${email}</b> and asks once more before anything is deleted.` : `${what}. You are signing in as <b>${email}</b>.`,
      button: del ? "Sign in to confirm" : "Sign in", link,
      foot: "This link works once and expires in 15 minutes. If you didn't ask for it, you can ignore this email." }),
  }); } catch (e) {
    const f = sendFailure(e);
    if (!f) throw e;
    await db.prepare("DELETE FROM links WHERE hash=?").bind(hash).run(); // not sent, so it doesn't count toward any limit
    return refusal(f);
  }
  return J({ ok: true, expiresIn: LINK_TTL / 1000 });
}

async function api(req, env, u) {
  const path = u.pathname.replace(/\/+$/, "");
  const body = async () => { try { return await req.json(); } catch { return {}; } };
  const db = env.DB;

  // Public endpoints for the web app and the native shells. No cookies are used anywhere; CORS is open.
  if (path === "/api/mobile/compatibility") {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    return Response.json({ product: "remoteSSD", apiVersion: API_VERSION, ready: true, build: await buildId(env, u) },
      { headers: { ...CORS, "cache-control": "no-store" } });
  }
  if (path === "/api/version" && req.method === "GET") return J({ build: await buildId(env, u), apiVersion: API_VERSION });
  if (path === "/api/config" && req.method === "GET") return J({ apiVersion: API_VERSION, apiUrl: u.origin, mcpUrl: env.MCP_URL || null, billing: !!env.STRIPE_SECRET_KEY,
    turnstileSiteKey: (env.TURNSTILE_SECRET && env.TURNSTILE_SITEKEY) || null,
    signInWith: signInLinks(env, u.origin) });

  // Sign in with Google or GitHub (src/oauth.js). A verified address gets the same one-time link (or, for the
  // desktop app, code) an email would carry. Nothing is emailed; new accounts are limited per network
  // (oauthGuard). Every row minted here has new_addr 2 (new address) or 3 (existing account), and the
  // email limits count only rows with new_addr below 2, so a sign-in never counts as an email sent.
  const g = await oauthSignIn(req, env, u, path, { safeEq,
    mintLink: async (email) => {
      const gd = await oauthGuard(env, req, email);
      if (gd.status) return gd;
      const token = b64url(rand(32)), now = Date.now();
      await db.prepare("INSERT INTO links(hash,email,expires,used,created,new_addr,ip_hash) VALUES(?,?,?,0,?,?,?)")
        .bind(await sha(token), email, now + LINK_TTL, now, gd.isNew ? 2 : 3, gd.ipHash).run();
      return token;
    },
    mintCode: async (email, challenge) => {
      const gd = await oauthGuard(env, req, email);
      if (gd.status) return gd;
      // Same row as an emailed code (links.code_hash), so POST /api/auth/verify redeems it with its five attempts.
      let value;
      do { value = crypto.getRandomValues(new Uint32Array(1))[0]; } while (value >= 4294000000);
      const code = String(value % 1000000).padStart(6, "0"), now = Date.now();
      await db.prepare("INSERT OR REPLACE INTO links(hash,email,expires,used,created,new_addr,ip_hash,code_hash) VALUES(?,?,?,0,?,?,?,?)")
        .bind(await sha(challenge), email, now + LINK_TTL, now, gd.isNew ? 2 : 3, gd.ipHash, await sha(challenge + ":" + code)).run();
      return code;
    } });
  if (g) return g;

  if (path === "/api/auth/request" && req.method === "POST") {
    const b = await body();
    const email = String(b.email || "").trim().toLowerCase();
    // `next`: a sign-in page of another remoteSSD service (the MCP server's OAuth sign-in) that the link
    // should open instead of /api/auth/verify. Only origins listed in SIGNIN_ORIGINS are allowed, so the
    // emailed token can't be sent anywhere else.
    let next = null;
    if (b.next) {
      try { next = new URL(String(b.next)); } catch {}
      const allowed = String(env.SIGNIN_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!next || !allowed.includes(next.origin)) return J({ errno: "EINVAL", error: "next is not an allowed sign-in page" }, 400);
    }
    if (!EMAIL_RE.test(email)) return J({ errno: "EINVAL", error: "enter a valid email address" }, 400);
    return emailLink(env, req, u, email, { next, captcha: b.captcha, useCode: b.method === "code" });
  }

  // The emailed link opens this page, which signs in with a POST. A GET never uses up the link, so mail
  // scanners that open links can't spend it.
  if (path === "/api/auth/verify" && req.method === "GET") {
    return card("remoteSSD sign-in", `<h1 id="h" class="center">Signing in…</h1><p id="m" class="muted center"></p>
<a id="go" class="btn primary" href="/" hidden>Open your drive</a><script>
const t=new URLSearchParams(location.search).get("token"),h=document.getElementById("h"),m=document.getElementById("m");
fetch("/api/auth/verify",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token:t})}).then(r=>r.json()).then(j=>{
 if(!j.session){h.textContent="Sign-in failed";const e=j.error||"Open the newest link we sent, or request a new one.";m.textContent=e.charAt(0).toUpperCase()+e.slice(1)+(/[.!?]$/.test(e)?"":".");return}
 try{localStorage.setItem("remotessd_session",j.session)}catch{}
 h.textContent=j.created?"Your drive is ready":"You're signed in";m.textContent="Signed in as "+j.account.email+".";document.getElementById("go").hidden=false;
});</script>`, { headers: { "referrer-policy": "no-referrer" } });
  }

  if (path === "/api/auth/verify" && req.method === "POST") {
    const b = await body();
    const token = String(b.token || "");
    // ttl: a shorter session, for a sign-in that only creates one key (the MCP server's OAuth sign-in).
    const ttl = b.ttl == null ? null : Math.min(Math.max(Number(b.ttl) || 0, 300), 30 * 86400);
    const now = Date.now();
    if (b.challenge !== undefined) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(b.challenge) || typeof b.code !== "string" || !/^[0-9]{6}$/.test(b.code))
        return J({ errno: "EINVAL", error: "enter the six-digit code from your email" }, 400);
      const proof = await sha(b.challenge + ":" + b.code);
      const row = await db.prepare(`UPDATE links SET attempts=attempts+1, used=(code_hash=?1)
        WHERE hash=?2 AND code_hash IS NOT NULL AND used=0 AND attempts<5 AND expires>?3
        RETURNING used,email`).bind(proof, await sha(b.challenge), now).first();
      if (!row?.used) return J({ errno: "EAUTH", error: "incorrect or expired code. Check the code or request another." }, 401);
      return out(await signIn(env, row.email, req.cf && req.cf.continent ? req.cf : b.where, ttl));
    }
    const link = await db.prepare("UPDATE links SET used=1 WHERE hash=? AND code_hash IS NULL AND used=0 AND expires>? RETURNING email").bind(await sha(token), now).first();
    if (!link) return J({ errno: "EAUTH", error: "this sign-in link has expired or was already used; ask for a new one" }, 401);
    return out(await signIn(env, link.email, req.cf && req.cf.continent ? req.cf : b.where, ttl));
  }

  // Billing hook (and dev test helper): set an account's plan and seats. Needs ADMIN_KEY.
  if (path === "/api/admin/plan" && req.method === "POST") {
    if (!(await safeEq(req.headers.get("x-admin-key"), env.ADMIN_KEY))) return J({ errno: "EAUTH", error: "admin only" }, 401);
    const b = await body();
    if (!planFor(env, b.plan)) return J({ errno: "EINVAL", error: "unknown plan" }, 400);
    return out(await setPlan(env, { email: b.email }, b.plan, Math.max(1, Number(b.seats) || 1), !!b.keepReads));
  }

  // Paid plans (src/billing.js). The webhook is signed by Stripe; the rest need the person's session key.
  if (path === "/api/billing" || path.startsWith("/api/billing/")) {
    // Without Stripe secrets (test deployments), checkout and the portal answer 503 instead of failing inside Stripe.
    if (!env.STRIPE_SECRET_KEY && (path === "/api/billing/checkout" || path === "/api/billing/portal")) {
      return J({ errno: "EUNAVAIL", error: "billing isn't set up on this deployment" }, 503);
    }
    return billingApi(req, env, u, path, async (r) => {
      const k = await keyStub(env, bearer(r));
      if (!k) return { error: J({ errno: "EAUTH", error: "missing or malformed key (Authorization: Bearer rssd_...)" }, 401) };
      const who = await k.stub.op("whoami", {}, k.auth);
      if (who.status !== 200) return { error: out(who) };
      if (who.key.kind !== "session") return { error: J({ errno: "EACCES", error: "billing needs a signed-in session, not an agent key" }, 403) };
      if (who.key.member) return { error: J({ errno: "EACCES", error: "only the team's owner can see or change billing" }, 403) };
      const acct = await db.prepare("SELECT * FROM accounts WHERE drive=?").bind(k.drive).first();
      return acct ? { acct } : { error: J({ errno: "ENOENT", error: "no account for this drive" }, 404) };
    });
  }

  // Agent sign-up (src/join.js).
  const jr = await joinApi(req, env, u, path, (t) => keyStub(env, t));
  if (jr) return jr;

  // Everything below is called with a key: Authorization: Bearer <session or agent key>.
  const k = await keyStub(env, bearer(req));
  if (!k) return J({ errno: "EAUTH", error: "missing or malformed key (Authorization: Bearer rssd_...)" }, 401);
  const call = async (op, a = {}) => out(await k.stub.op(op, a, k.auth));
  if (path === "/api/me" && req.method === "GET") return call("whoami");
  if (path === "/api/usage" && req.method === "GET") return call("usage");
  if (path === "/api/size" && req.method === "GET") return call("size");
  if (path === "/api/keys" && req.method === "GET") return call("keys_list", { limit: u.searchParams.get("limit"), offset: u.searchParams.get("offset") });
  if (path === "/api/keys" && req.method === "POST") {
    const b = await body();
    // The desktop app (x-client: desktop) makes a key each time someone signs in on it. A sign-out in the web
    // app leaves it no session to revoke the old one with, so its new key replaces earlier whole-drive keys
    // with the same "Desktop: <hostname>" name.
    const replaceSame = req.headers.get("x-client") === "desktop" && /^Desktop: /.test(String(b.name || ""));
    return call("keys_create", { name: b.name, folder: b.folder, readOnly: !!b.readOnly, ttl: b.ttl, replaceSame });
  }
  // End-to-end encryption (docs/e2ee.md): the drive key's envelopes, one per device or agent public key.
  if (path === "/api/e2ee" && req.method === "GET") return call("e2ee_get", { fp: u.searchParams.get("fp") });
  if (path === "/api/e2ee/enable" && req.method === "POST") return call("e2ee_enable", { envelopes: (await body()).envelopes });
  if (path === "/api/e2ee/grant" && req.method === "POST") return call("e2ee_grant", { recipients: (await body()).recipients });
  if (path === "/api/e2ee/requests" && req.method === "POST") { const b = await body(); return call("e2ee_request", { fp: b.fp, pk: b.pk, label: b.label }); }
  if (path === "/api/e2ee/rekey" && req.method === "POST") { const b = await body(); return call("e2ee_rekey", { action: b.action, epoch: b.epoch, envelopes: b.envelopes }); }
  if (path === "/api/e2ee/requests" && req.method === "GET") return call("e2ee_requests");
  if (path === "/api/e2ee/envelopes" && req.method === "PUT") { const b = await body(); return call("e2ee_put", { fp: b.fp, pk: b.pk, label: b.label, envelope: b.envelope, self: !!b.self }); }
  const em = path.match(/^\/api\/e2ee\/envelopes\/([0-9a-f]{32})$/);
  if (em && req.method === "DELETE") return call("e2ee_del", { fp: em[1] });
  const rm = path.match(/^\/api\/keys\/([0-9a-f]{12})(\/revoke)?$/);
  if (rm && (req.method === "DELETE" || (req.method === "POST" && rm[2]))) return call("keys_revoke", { id: rm[1] });
  if (path === "/api/auth/logout" && req.method === "POST") return call("logout");
  // Deleting the account needs a sign-in from the last 10 minutes; this emails a link that gives one.
  if (path === "/api/account/delete-link" && req.method === "POST") {
    const who = await k.stub.op("whoami", {}, k.auth);
    if (who.status !== 200) return out(who);
    if (who.key.kind !== "session") return J({ errno: "EACCES", error: "this needs a signed-in session, not an agent key" }, 403);
    if (who.key.member) return J({ errno: "EACCES", error: "only the team's owner can delete this account; switch to your own drive to delete yours" }, 403);
    const acct = await db.prepare("SELECT email FROM accounts WHERE drive=?").bind(k.drive).first();
    if (!acct) return J({ errno: "ENOENT", error: "no account for this drive" }, 404);
    return emailLink(env, req, u, acct.email, { then: "delete" });
  }
  // The person behind a session: { who, acct, email } (email is the member's for a team member's session).
  const person = async () => {
    const who = await k.stub.op("whoami", {}, k.auth);
    if (who.status !== 200) return { error: out(who) };
    if (who.key.kind !== "session") return { error: J({ errno: "EACCES", error: "this needs a signed-in session, not an agent key" }, 403) };
    const acct = await db.prepare("SELECT * FROM accounts WHERE drive=?").bind(k.drive).first();
    if (!acct) return { error: J({ errno: "ENOENT", error: "no account for this drive" }, 404) };
    return { who, acct, email: who.key.member || acct.email };
  };
  // Drives this person can use (their own and Team drives they were added to), and switching between them:
  // the switch signs in to the other drive and ends this session.
  if (path === "/api/drives" && req.method === "GET") {
    const p = await person();
    return p.error || J({ current: k.drive, email: p.email, role: p.who.key.member ? "member" : "owner", drives: await drivesOf(env, p.email) });
  }
  if (path === "/api/drives/switch" && req.method === "POST") {
    const p = await person();
    if (p.error) return p.error;
    const r = await signIn(env, p.email, req.cf && req.cf.continent ? req.cf : null, null, { drive: String((await body()).drive || "") });
    if (r.status === 200) await k.stub.op("logout", {}, k.auth);
    return out(r);
  }
  // Team members (Team plan): the owner adds people by email, up to seats - 1 (the owner has one seat).
  // A member signs in with their own email and lands in this drive; removing them turns off their sessions
  // and keys at once. An agent can't add anyone itself: it asks with POST /api/members/request and gets a
  // link, and the owner confirms the list in the web app.
  if (path === "/api/members" || path.startsWith("/api/members/")) {
    if (path === "/api/members/request" && req.method === "POST") return memberRequest(req, env, u, k, await body());
    const p = await person();
    if (p.error) return p.error;
    if (p.who.key.member) return J({ errno: "EACCES", error: "only the team's owner can manage members" }, 403);
    const { acct } = p, room = roomOf(acct);
    const list = () => membersOf(env, acct);
    if (path === "/api/members" && req.method === "GET") return J({ plan: acct.plan, seats: acct.seats, room, owner: acct.email, members: await list() });
    if (path === "/api/members" && req.method === "POST") {
      const r = await addMembers(env, req, u, acct, [String((await body()).email || "")]);
      if (r.error) return r.error;
      const x = r.skipped[0];
      if (x) return J({ errno: x.errno, error: x.reason }, x.errno === "EINVAL" ? 400 : 409);
      return J({ ok: true, members: await list() });
    }
    const rq = path.match(/^\/api\/members\/request\/([0-9a-f]{32})$/);
    if (rq) {
      const row = await db.prepare("SELECT * FROM member_requests WHERE id=? AND drive=?").bind(rq[1], acct.drive).first();
      if (!row) return J({ errno: "ENOENT", error: "no such request for this drive" }, 404);
      const view = (r) => ({ id: r.id, emails: JSON.parse(r.emails), by: r.by_name, status: r.status !== "pending" ? r.status : r.expires > Date.now() ? "pending" : "expired",
        expires: r.expires });
      if (req.method === "GET") return J({ ...view(row), room, used: (await list()).length });
      if (req.method === "POST") {
        const confirm = !!(await body()).confirm;
        const claimed = await db.prepare("UPDATE member_requests SET status=? WHERE id=? AND status='pending' AND expires>? RETURNING *")
          .bind(confirm ? "confirmed" : "dismissed", row.id, Date.now()).first();
        if (!claimed) return J({ errno: "EEXPIRED", error: "this request was already used or has expired; ask your agent to send a new one", ...view(row) }, 410);
        if (!confirm) return J({ ...view(claimed), added: [], skipped: [] });
        const r = await addMembers(env, req, u, acct, JSON.parse(claimed.emails));
        if (r.error) return r.error;
        return J({ ...view(claimed), added: r.added, skipped: r.skipped, members: await list() });
      }
    }
    const dm = path.match(/^\/api\/members\/([^/]+)$/);
    if (dm && req.method === "DELETE") {
      const email = decodeURIComponent(dm[1]).trim().toLowerCase();
      const r = await db.prepare("DELETE FROM members WHERE drive=? AND email=?").bind(acct.drive, email).run();
      if (!r.meta.changes) return J({ errno: "ENOENT", error: "no such member" }, 404);
      const rv = await k.stub.op("member_revoke", { email }, { internal: true });
      return J({ ok: true, revoked: rv.revoked || 0, members: await list() });
    }
    return J({ errno: "ENOENT", error: "no such API" }, 404);
  }
  // A one-time ticket, valid 60 s, for opening the change feed (watch?ticket=) without putting the key in a URL.
  if (path === "/api/watch-ticket" && req.method === "POST") return call("watch_ticket");
  // A download link: a ticket for one file that expires in 5 minutes, so no key is put in a URL. It can be read
  // more than once until then, so a resumed Range download works.
  // The native shells open it in the system browser; the browser app uses it too, so big files stream
  // straight to disk.
  if (path === "/api/links" && req.method === "POST") {
    const p = String((await body()).path || "");
    if (!p.startsWith("/")) return J({ errno: "EINVAL", error: "path must start with /" }, 400);
    const r = await k.stub.op("link_create", { path: p }, k.auth);
    if (r.status !== 200) return out(r);
    const url = `${publicUrl(env, u)}/d/-/read?path=${encodeURIComponent(r.path)}&dl=1&ticket=${encodeURIComponent(r.ticket)}`;
    return J({ url, expires: r.expires });
  }
  // An upload link: a one-time ticket, valid 15 minutes, that lets one PUT of raw bytes write exactly this path (docs/api.md).
  if (path === "/api/upload-links" && req.method === "POST") {
    const b = await body(), p = String(b.path || "");
    if (!p.startsWith("/")) return J({ errno: "EINVAL", error: "path must start with /" }, 400);
    if (b.ifVersion != null && !(Number.isInteger(b.ifVersion) && b.ifVersion >= 0)) return J({ errno: "EINVAL", error: "ifVersion must be a whole number, 0 or more" }, 400);
    const r = await k.stub.op("ul_ticket", { path: p, ifVersion: b.ifVersion }, k.auth);
    if (r.status !== 200) return out(r);
    return J({ url: `${publicUrl(env, u)}/d/-/upload?ticket=${encodeURIComponent(r.ticket)}`, path: r.path, drive: r.drive, expires: r.expires });
  }
  return J({ errno: "ENOENT", error: "no such API" }, 404);
}

// ---------- team members ----------
const roomOf = (acct) => (PLANS[acct.plan]?.perSeat ? acct.seats - 1 : 0); // the owner has one seat
async function membersOf(env, acct) {
  const room = roomOf(acct);
  return (await env.DB.prepare("SELECT email, added FROM members WHERE drive=? ORDER BY added, email").bind(acct.drive).all()).results
    .map((m, i) => ({ ...m, active: i < room }));
}
const MAX_REQUEST = 100; // most addresses in one agent request
const REQUESTS_HOURLY = 20; // agent requests per drive an hour
const REQUEST_TTL = 7 * 86400_000;

// Adds each address in order while seats last and emails each new member an invitation (not with TEST_KEY).
// Returns { added: [email], skipped: [{ email, errno, reason }] } or { error: Response }.
async function addMembers(env, req, u, acct, emails) {
  if (!PLANS[acct.plan]?.perSeat) return { error: J({ errno: "EACCES", error: "team members need the Team plan" }, 403) };
  const db = env.DB, room = roomOf(acct), added = [], skipped = [];
  let n = (await db.prepare("SELECT COUNT(*) AS n FROM members WHERE drive=?").bind(acct.drive).first()).n;
  const test = await testKeyOk(env, req);
  for (const raw of emails) {
    const email = String(raw || "").trim().toLowerCase();
    const skip = (errno, reason) => skipped.push({ email, errno, reason });
    if (!EMAIL_RE.test(email)) { skip("EINVAL", "enter a valid email address"); continue; }
    if (email === acct.email) { skip("EINVAL", "you're the owner of this drive already"); continue; }
    if (n >= room) { skip("ESEATS", `all ${acct.seats} seats are used (you count as one); add seats in Billing first`); continue; }
    const r = await db.prepare("INSERT OR IGNORE INTO members(drive,email,added) VALUES(?,?,?)").bind(acct.drive, email, Date.now()).run();
    if (!r.meta.changes) { skip("EEXIST", "that person is already a member"); continue; }
    n++; added.push(email);
    if (test) continue;
    const link = `${publicUrl(env, u)}/signin`;
    try { await sendEmail(env, {
      to: email, subject: `${acct.email} added you to a remoteSSD team drive`,
      text: `${acct.email} added you to their remoteSSD team drive.\n\nSign in with this email address (${email}) to open it:\n${link}\n`,
      html: brandEmail({ intro: `<b>${acct.email}</b> added you to their remoteSSD team drive. Sign in as <b>${email}</b> to open it.`,
        button: "Open the drive", link, foot: "No password needed: you get a sign-in code by email, or sign in with Google or GitHub." }),
    }); } catch (e) { if (!sendFailure(e)) throw e; } // the member is added either way; they can sign in without the email
  }
  return { added, skipped };
}

// POST /api/members/request {emails}: an agent key (or session) of the drive's owner asks to add people.
// Only keys that already reach the whole drive with writes may ask. Nobody is added here: the answer has a
// confirm_url for the owner, who sees the list in the web app and confirms it.
async function memberRequest(req, env, u, k, b) {
  const db = env.DB, now = Date.now();
  const who = await k.stub.op("whoami", {}, k.auth);
  if (who.status !== 200) return out(who);
  const key = who.key;
  if (key.kind !== "session" && key.kind !== "agent") return J({ errno: "EACCES", error: "this key can't ask to add members" }, 403);
  if (key.member) return J({ errno: "EACCES", error: "only the team's owner (or the owner's agents) can add members" }, 403);
  if (key.readOnly || (key.folder && key.folder !== "/")) return J({ errno: "EACCES", error: "adding members needs a key for the whole drive that can write" }, 403);
  const acct = await db.prepare("SELECT * FROM accounts WHERE drive=?").bind(k.drive).first();
  if (!acct) return J({ errno: "ENOENT", error: "no account for this drive" }, 404);
  if (!PLANS[acct.plan]?.perSeat) return J({ errno: "EACCES", error: "team members need the Team plan; the owner can upgrade in Billing" }, 403);
  const list = Array.isArray(b.emails) ? b.emails : String(b.emails || "").split(/[\s,;]+/);
  const seen = new Set(), emails = [], invalid = [];
  for (const raw of list) {
    const e = String(raw || "").trim().toLowerCase();
    if (!e || seen.has(e)) continue;
    seen.add(e);
    (EMAIL_RE.test(e) && e !== acct.email ? emails : invalid).push(e);
  }
  if (!emails.length) return J({ errno: "EINVAL", error: "emails must list at least one valid address other than the owner's", invalid }, 400);
  if (emails.length > MAX_REQUEST) return J({ errno: "EINVAL", error: `at most ${MAX_REQUEST} addresses in one request` }, 400);
  const recent = (await db.prepare("SELECT COUNT(*) AS n FROM member_requests WHERE drive=? AND created>?").bind(acct.drive, now - 3600_000).first()).n;
  if (recent >= REQUESTS_HOURLY) return J({ errno: "ERATE", error: "too many member requests for this drive in the last hour; try again later" }, 429);
  const id = hex(rand(16));
  const by = key.kind === "agent" ? key.name : "you";
  await db.prepare("INSERT INTO member_requests(id,drive,emails,by_name,status,created,expires) VALUES(?,?,?,?,'pending',?,?)")
    .bind(id, acct.drive, JSON.stringify(emails), String(by || "an agent").slice(0, 100), now, now + REQUEST_TTL).run();
  const members = await membersOf(env, acct);
  const already = emails.filter((e) => members.some((m) => m.email === e));
  return J({ request_id: id, confirm_url: `${publicUrl(env, u)}/members?confirm=${id}`, emails, invalid, already_members: already,
    seats_free: Math.max(0, roomOf(acct) - members.length), expires_in: REQUEST_TTL / 1000,
    note: "Nobody is added yet. Give the confirm_url to the drive's owner; they open it, check the list and confirm." });
}

// Request totals over every drive, and the test cap (null when DRIVE_CAP is unset), for monitoring ("requests" against "cap").
async function stats(env) {
  const drives = String(env.DRIVES || "").split(",").filter(Boolean);
  if (env.DB) for (const r of (await env.DB.prepare("SELECT drive FROM accounts").all()).results) drives.push(r.drive);
  const per = {};
  for (const d of drives) { const { status, ...s } = await stubFor(env, d).op("meter", {}, { internal: true }); per[d] = s; }
  const driveRequests = Object.values(per).reduce((t, s) => t + s.requests, 0);
  // Drives count only the drive operations they serve. The Worker's own count (ops_hourly, src/obs.js) also
  // has account API calls, the MCP server's calls through its service binding and requests that reach no
  // drive, so the larger of the two is reported.
  let workerRequests = null;
  if (env.DB) { try { workerRequests = (await env.DB.prepare("SELECT COALESCE(SUM(requests),0) AS n FROM ops_hourly").first()).n; } catch {} }
  const requests = Math.max(driveRequests, workerRequests || 0);
  const cap = Number(env.DRIVE_CAP) ? Number(env.DRIVE_CAP) * Math.max(drives.length, Number(env.MAX_ACCOUNTS || 0)) : null;
  return J({ requests, driveRequests, workerRequests, cap, drives: per });
}

// Hashed build files (/assets/*). A missing one would otherwise get the single-page-app fallback: the
// HTML page, with the year-long immutable cache header of /assets/. That happens for a short while after
// a deploy, before new files have reached every location, and for pages still open from an older build.
// A browser refuses HTML as a script or stylesheet and would keep the bad copy for a year, so answer 404
// without caching instead.
async function hashedAsset(req, env) {
  const r = await env.ASSETS.fetch(req);
  if (!(r.headers.get("content-type") || "").startsWith("text/html")) return r;
  return new Response("not found\n", { status: 404, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
}

// Drive answers are served from the web app's origin, where the session key lives. A file read in a browser
// (a download link, or any ?key= URL someone is sent) must never run as a page there: no type sniffing,
// file bytes as octet-stream, and a sandbox CSP so not even an HTML or SVG file gets scripts or the origin.
export function harden(res) {
  const h = new Headers(res.headers);
  if (!h.has("content-type")) h.set("content-type", "application/octet-stream");
  h.set("x-content-type-options", "nosniff");
  h.set("content-security-policy", "default-src 'none'; sandbox; frame-ancestors 'none'");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

export default {
  async fetch(req, env, ctx) {
    let u = new URL(req.url);
    const cj = u.pathname.match(/^(\/d\/[\w-]+\/(?:clone|extract))\/([0-9a-f]{24})$/); // GET /d/<drive>/clone/<job> or /extract/<job>
    if (cj) { u.pathname = cj[1]; u.searchParams.set("job", cj[2]); req = new Request(u, req); u = new URL(req.url); }
    try {
      if (u.pathname.startsWith("/api/")) return await api(req, env, u);
      if (u.pathname === "/join.txt") return joinTxt(env, u);
      if (u.pathname.startsWith("/releases/") || u.pathname === "/install.sh") return await releases(req, env, u);
      if (u.pathname.startsWith("/assets/") && env.ASSETS) return await hashedAsset(req, env);
    } catch (e) {
      console.log(JSON.stringify({ apiError: String(e && e.stack || e).slice(0, 500) }));
      if (isBusyError(e)) return busyAnswer();
      return J({ errno: "EIO", error: "internal error" }, 500);
    }
    const devKey = env.DEV === "1" && await safeEq(req.headers.get("x-key"), env.KEY);
    if (u.pathname === "/_purge" && env.DEV !== "1") return J({ errno: "ENOENT", error: "not found" }, 404); // it empties the chunk bucket: test deployments only
    if (u.pathname === "/__stats" || u.pathname === "/_purge") {
      const admin = (await safeEq(req.headers.get("x-admin-key"), env.ADMIN_KEY)) || (await safeEq(req.headers.get("x-key"), env.ADMIN_KEY));
      if (!admin && !devKey) return J({ errno: "EAUTH", error: "admin only" }, 401);
      if (u.pathname === "/__stats") return stats(env);
    }
    const m = u.pathname.match(/^\/d\/([\w-]+)\/(\w+)$/);
    if (!m && u.pathname !== "/_purge") return J({ errno: "ENOENT", error: "not found" }, 404);
    let drive = m && m[1], auth;
    // Browsers and Node's WebSocket can't set headers, so the change feed takes ?ticket= (from
    // POST /api/watch-ticket) and download links take ?ticket= (from POST /api/links). Both still take
    // ?key= from older clients; neither query value is ever logged (src/obs.js logs paths only).
    const qt = m && (m[2] === "watch" || m[2] === "read" || m[2] === "upload") ? u.searchParams.get("ticket") : null;
    const qk = qt || (m && (m[2] === "watch" || m[2] === "read") ? u.searchParams.get("key") : null);
    const tok = bearer(req) || (TOKEN_RE.test(qk || "") ? qk : null);
    const ip = req.headers.get("cf-connecting-ip") || "";
    if (tok) {
      const k = await keyStub(env, tok);
      if (!k) return J({ errno: "EAUTH", error: "malformed key" }, 401);
      if (drive !== "-" && drive !== k.drive) return J({ errno: "EACCES", error: "this key is for another drive" }, 403);
      drive = k.drive; auth = k.auth;
      if (ip) auth.ip = ip; // the drive counts wrong keys per network too, in memory
      const blocked = ip ? badKeyBlock(ip, drive) : null;
      if (blocked) return blocked;
    } else if (devKey || u.pathname === "/_purge") {
      auth = { dev: true };
    } else {
      return J({ errno: "EAUTH", error: "missing key: send Authorization: Bearer <key>" }, 401);
    }
    // An upload link: one PUT or POST of raw bytes. The ticket is spent here, and the request then runs as an
    // ordinary write of the ticket's one path by the key that asked for it, so scope, read-only, versions,
    // quota, billing, the change feed and encryption rules are the write's own. A big file uses the chunked
    // upload instead: op=chunk (PUT, the ticket stays valid and its time starts again) for each chunk, then
    // op=commit (POST, the chunk list; spends the ticket) for the path the ticket names.
    let ul = false;
    if (m && m[2] === "upload") {
      const step = { chunk: "chunk", commit: "commit" }[u.searchParams.get("op")] || "write";
      const meth = step === "chunk" ? ["PUT"] : step === "commit" ? ["POST"] : ["PUT", "POST"];
      if (!qt || tok !== qt || !meth.includes(req.method)) return J({ errno: "EINVAL", error: "PUT the file's bytes to the upload link (a big file: PUT each chunk with op=chunk, then POST the chunk list with op=commit)" }, 405);
      auth.ul = true;
      const c = await stubFor(env, drive).op("ul_claim", { keep: step === "chunk" }, auth);
      if (c.status !== 200) { const r = out(c); return harden(c.status === 401 && ip ? await badKey(env, ip, drive, r) : r); }
      auth = { h: c.h }; if (ip) auth.ip = ip;
      u.searchParams.delete("ticket"); u.searchParams.delete("op");
      if (step !== "chunk") { u.searchParams.set("path", c.path); if (c.ifVersion != null) u.searchParams.set("ifVersion", c.ifVersion); }
      m[2] = step; ul = step === "write" ? "POST" : req.method;
    }
    const over = m && OVER_LIMIT.get(drive);
    if (over && over.n >= 20 && over.until > Date.now() && (over.all || !(READ_OPS.has(m[2]) || (m[2] === "chunk" && req.method === "GET")))) return J(over.body, 429);
    if (m) { auth.op = m[2]; auth.method = req.method; }
    // The number of the drive key the client encrypts with (end-to-end encrypted drives refuse requests without it).
    const xe = req.headers.get("x-e2ee");
    if (xe && /^[1-9][0-9]{0,8}$/.test(xe)) auth.e2ee = xe;
    // A browser can't set headers on a WebSocket, so the change feed also takes it as ?e2ee=.
    const qe = m && m[2] === "watch" && u.searchParams.get("e2ee");
    if (!auth.e2ee && qe && /^[1-9][0-9]{0,8}$/.test(qe)) auth.e2ee = qe;
    if (m && m[2] === "read" && !bearer(req) && qt && tok === qt) auth.dl = true; // a download ticket may be redeemed
    // A big-file read is charged per R2 object it streams, so the drive needs the range asked for.
    if (m && m[2] === "read") auth.rng = { range: req.headers.get("range"), off: u.searchParams.get("off"), len: u.searchParams.get("len") };
    if (env.DEV === "1" && req.headers.get("x-cost") === "1") auth.cost = true; // dev: answers carry _cost

    // Hand the request to drive.js as an already-authorised request, with a DRIVE namespace whose stubs
    // carry this request's auth into every Durable Object call.
    INNER = INNER || b64url(rand(24));
    const url = new URL(req.url);
    if (m) url.pathname = `/d/${drive}/${m[2]}`;
    if (ul) url.search = u.search;
    url.searchParams.delete("key"); url.searchParams.delete("ticket");
    const headers = new Headers(req.headers);
    headers.delete("authorization"); headers.delete("x-rssd-auth"); headers.set("x-key", INNER);
    // A request without a key number may be for an encrypted drive whose key the server holds: then the Worker
    // translates it (src/e2ee-proxy.js). Its body is kept so it can be sent again that way.
    const mayProxy = !!(m && tok && !auth.e2ee && m[2] !== "watch");
    // Chunk reads and clone status pass the drive's encryption check (they never return plaintext), so a plain
    // one would get an encrypted drive's raw answer: the drive's state is looked up first for those.
    let known = mayProxy ? knownState(drive) : null;
    if (mayProxy && !known && (m[2] === "chunk" || m[2] === "clone" || m[2] === "extract")) { const st = await e2eeState(env, stubFor(env, drive), drive, auth); if (st.crypt) known = st; }
    const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.body;
    const cl = req.headers.get("content-length");
    const kept = mayProxy && hasBody && (known || (cl != null && Number(cl) <= 16 << 20)) ? new Uint8Array(await req.arrayBuffer()) : null;
    const inner = new Request(url, { method: ul || req.method, headers, body: kept || req.body, duplex: "half" });
    const wrap = (s) => ({
      op: async (name, a) => {
        const r = await s.op(name, a, auth);
        if (name === "restore" && r && r.carry) { // write keys and usage back after the restore (see AccountDrive.restore)
          const { carry, ...rest } = r;
          let ok = false;
          for (let i = 0; i < 5 && !ok; i++) {
            await new Promise((res) => setTimeout(res, 300 * (i + 1)));
            try { ok = (await stubFor(env, drive).op("reapply", carry, { internal: true })).status === 200; } catch {}
          }
          return ok ? rest : { status: 500, errno: "EIO", error: "restored, but writing keys back failed; retry" };
        }
        return r;
      },
      fetch: (r) => { const h = new Headers(r.headers); h.set("x-rssd-auth", JSON.stringify(auth)); return s.fetch(new Request(r, { headers: h })); },
    });
    const DRIVE = { idFromName: (n) => env.DRIVE.idFromName(n), get: (id) => wrap(env.DRIVE.get(id)) };
    const run = (r) => driveWorker.fetch(r, { ...env, KEY: INNER, DRIVES: drive || "", DRIVE }, ctx);
    const proxied = (st) => proxyRequest({ op: m[2], req, u, body: kept || new Uint8Array(0), crypt: st.crypt, epoch: st.epoch, drive, auth, run, inner: headers });
    let res;
    try {
      if (known) {
        res = await proxied(known);
        if (res.status === 409 || res.status === 403) { // the key changed (a re-key), or the server's copy was removed
          const e = await res.clone().json().catch(() => ({}));
          if (e.errno === "EE2EEKEY" || e.errno === "EE2EE") {
            forgetState(drive);
            const st = await e2eeState(env, stubFor(env, drive), drive, auth, true);
            // Without the server's copy now (end-to-end mode), the drive answers the request as sent.
            if (st.crypt) res = await proxied(st); else { delete auth.e2ee; delete auth.proxy; auth.op = m[2]; auth.method = req.method; res = await run(inner); }
          }
        }
      } else {
        res = await run(inner);
        // An encrypted drive refuses a plain request before changing anything (400 for search, clone and big
        // writes, 403 for the rest), so it can be sent again translated.
        if (mayProxy && (res.status === 403 || res.status === 400) && (!hasBody || kept)) {
          const e = await res.clone().json().catch(() => ({}));
          if (e.errno === "EE2EE") { const st = await e2eeState(env, stubFor(env, drive), drive, auth, true); if (st.crypt) { delete auth.e2ee; res = await proxied(st); } }
        }
      }
    } catch (e) {
      // The runtime turned the request away before the drive ran it, so the client may send it again.
      if (/overloaded/i.test(String(e && e.message))) return J({ errno: "EBUSY", error: "the drive is busy; try again" }, 503);
      if (e && e.status === 413) return J({ errno: "E2BIG", error: "the request is too large once decompressed" }, 413);
      throw e;
    }
    if (res.status === 429 && m && m[2] !== "watch") {
      try {
        const body = await res.clone().json();
        if (body.errno === "EQUOTA") {
          const now = Date.now(), o = OVER_LIMIT.get(drive);
          const n = o && o.until > now ? o.n + 1 : 1;
          OVER_LIMIT.set(drive, { n, until: n === 1 || n === 20 ? now + 60_000 : o.until, all: !/Reading existing files still works/.test(body.error || ""), body });
          if (OVER_LIMIT.size > 10000) OVER_LIMIT.clear();
        }
      } catch {}
    }
    if ((res.status === 401 || res.status === 429) && ip && tok) res = await badKey(env, ip, drive, res);
    if (m && m[2] === "read" && u.searchParams.get("dl") === "1" && res.ok) { // download link: save as a file
      const name = (u.searchParams.get("path") || "file").split("/").filter(Boolean).pop() || "file";
      const h = new Headers(res.headers);
      h.set("content-disposition", `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`);
      h.set("content-type", "application/octet-stream"); h.set("cache-control", "no-store"); h.set("referrer-policy", "no-referrer");
      return harden(new Response(res.body, { status: res.status, headers: h }));
    }
    return res.status === 101 ? res : harden(res);
  },
};
