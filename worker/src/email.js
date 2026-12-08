// The email sender, behind one small interface: sendEmail(env, { to, subject, text, html }).
// EMAIL_MODE selects the sender:
//   "log"        (dev) writes the message, including the sign-in link, to the Worker log. Tests read it with `wrangler tail`.
//   "cloudflare" sends through Cloudflare Email Sending with the `send_email` binding named EMAIL,
//                from EMAIL_FROM (for example "remoteSSD <signin@remotessd.com>"). The domain must have
//                Email Sending enabled (wrangler email sending enable remotessd.com).
//   "relay"      posts the message to EMAIL_RELAY_URL with the FORWARD_SECRET header, for a deployment whose
//                sending domain's zone is in another Cloudflare account; the forwarder (forward/) in that
//                account sends it with its own send_email binding.
//   "nightmail"  posts the message to Nightmail's API (an Amazon SES based email API) with the NIGHTMAIL_API_KEY
//                secret, from EMAIL_FROM. The sending domain must be verified in the Nightmail workspace.
// EMAIL_FALLBACK (optional) names a second mode from the list above. When the first send fails for any reason
// (a refusal, a sending limit, the service unreachable), the same message goes out through the fallback, and
// only the fallback's error reaches the caller.
import { log, count, emailId } from "./obs.js";
import { sha } from "./account-drive.js";
import { FORWARD_HEADER } from "./forwarded.js";

export async function sendEmail(env, msg) {
  const mode = env.EMAIL_MODE || "log";
  count("emails");
  const fallback = env.EMAIL_FALLBACK && env.EMAIL_FALLBACK !== mode ? env.EMAIL_FALLBACK : null;
  if (!fallback) return sendWith(env, mode, msg);
  try { return await sendWith(env, mode, msg); }
  catch (e) {
    log("warn", "email_fallback", { from: mode, to: fallback, code: (e && e.code) || null });
    return sendWith(env, fallback, msg);
  }
}

async function sendWith(env, mode, msg) {
  // Test deployments only: EMAIL_SIMULATE_ERROR="E_DAILY_LIMIT_EXCEEDED" makes every send fail with that
  // code, to check what people see when the sending quota is used up.
  if (env.EMAIL_SIMULATE_ERROR && env.ENV !== "production") {
    const e = new Error(`simulated email failure (${env.EMAIL_SIMULATE_ERROR})`);
    e.code = env.EMAIL_SIMULATE_ERROR;
    throw e;
  }
  if (mode === "log") {
    console.log(JSON.stringify({ email: { to: msg.to, subject: msg.subject, text: msg.text } }));
    return { ok: true, mode };
  }
  if (mode === "cloudflare") {
    if (!env.EMAIL || !env.EMAIL_FROM) throw new Error("EMAIL binding or EMAIL_FROM missing");
    // EMAIL_FROM may be "Name <addr>"; the binding takes { name, email } for a display name.
    const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(env.EMAIL_FROM);
    const from = m ? { name: m[1].replace(/^"|"$/g, ""), email: m[2] } : env.EMAIL_FROM;
    try {
      const r = await env.EMAIL.send({ from, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html });
      log("info", "email_sent", { to: await emailId(env, msg.to), messageId: r && r.messageId });
      return { ok: true, mode, id: r && r.messageId };
    } catch (e) {
      log("error", "email_failed", { to: await emailId(env, msg.to), code: e && e.code, message: String(e && e.message || e) });
      throw e;
    }
  }
  if (mode === "relay") {
    if (!env.EMAIL_RELAY_URL || !env.FORWARD_SECRET || !env.EMAIL_FROM) throw new Error("EMAIL_RELAY_URL, FORWARD_SECRET or EMAIL_FROM missing");
    const r = await fetch(env.EMAIL_RELAY_URL, { method: "POST", headers: { "content-type": "application/json", [FORWARD_HEADER]: env.FORWARD_SECRET },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html }) });
    const b = await r.json().catch(() => ({}));
    if (!r.ok || !b.ok) {
      log("error", "email_failed", { to: await emailId(env, msg.to), code: b.code, message: String(b.error || r.status) });
      const e = new Error(b.error || "email relay answered " + r.status); e.code = b.code; throw e;
    }
    log("info", "email_sent", { to: await emailId(env, msg.to), messageId: b.id });
    return { ok: true, mode, id: b.id };
  }
  if (mode === "nightmail") {
    if (!env.NIGHTMAIL_API_KEY || !env.EMAIL_FROM) throw new Error("NIGHTMAIL_API_KEY or EMAIL_FROM missing");
    let r, b = {};
    try {
      r = await fetch(env.NIGHTMAIL_URL || "https://nightmail.dev/v1/emails/send", { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${env.NIGHTMAIL_API_KEY}` },
        body: JSON.stringify({ from: env.EMAIL_FROM, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html }) });
      b = await r.json().catch(() => ({}));
    } catch (e) {
      log("error", "email_failed", { to: await emailId(env, msg.to), mode, message: String(e && e.message || e) });
      throw e;
    }
    if (!r.ok) {
      const code = (b.error && b.error.code) || String(r.status);
      log("error", "email_failed", { to: await emailId(env, msg.to), mode, code, status: r.status });
      const e = new Error((b.error && b.error.message) || "nightmail answered " + r.status); e.code = code; throw e;
    }
    const id = b.id || (b.data && b.data.id) || null;
    log("info", "email_sent", { to: await emailId(env, msg.to), mode, messageId: id });
    return { ok: true, mode, id };
  }
  throw new Error("unknown EMAIL_MODE " + mode);
}

// The caller's IP. The MCP server signs people in through its service binding, where the request has no
// cf-connecting-ip of its own, so it passes the browser's IP in CLIENT_IP_HEADER. That header is believed
// only on requests that arrived through the McpBinding entrypoint (src/ops.js), which marks them here;
// on anything from the internet it is ignored.
export const CLIENT_IP_HEADER = "x-rssd-client-ip";
const VIA_BINDING = new WeakSet();
export const trustClientIp = (req) => { VIA_BINDING.add(req); return req; };
export function clientIp(req) {
  return (VIA_BINDING.has(req) && req.headers.get(CLIENT_IP_HEADER)) || req.headers.get("cf-connecting-ip") || "";
}
// Rows store only this hash of the IP (the prefix predates sign-in links; agent sign-ups used it first).
export const ipHashOf = (ip) => (ip ? sha("join-ip:" + ip) : null);

const waitText = (sec) => (sec <= 90 ? "a minute" : sec < 3600 ? `about ${Math.ceil(sec / 60)} minutes` : "about an hour");
const refuse = (status, errno, error, retryAfter) => ({ status, errno, error, retry_after: Math.max(1, Math.ceil(retryAfter)) });

// An answer for a refusal from emailGuard or sendFailure, with a Retry-After header.
export function refusal(r) {
  const { status, ...body } = r;
  return Response.json(body, { status, headers: { "cache-control": "no-store", "retry-after": String(body.retry_after || 60) } });
}

// Abuse guards for the emails anyone can trigger (sign-in links and agent sign-ups). Each email costs
// money (Cloudflare Email Sending) and uses the account's daily sending quota, which every sign-in shares.
// 1. Per network: the optional rate-limit binding EMAIL_RL, all emails (per Cloudflare location, approximate).
// 2. Per address: at most PER_ADDRESS_DAILY of each kind a day, which bounds what one account can cost.
// Addresses that have no account yet ("new" below) also have to pass:
// 3. Per network: at most NEW_EMAIL_PER_IP_HOURLY (default 3) emails an hour to new addresses, sign-in
//    links and agent sign-ups together, counted in D1 so it holds across every location.
// 4. Over the whole deployment: at most NEW_EMAIL_HOURLY (default 500) per clock hour of each kind (signup_counts).
// 5. Sign-in links only, when TURNSTILE_SECRET is set: a Turnstile token (`captcha`) that siteverify accepts.
//    Agent sign-ups (/api/join) can't solve a challenge, so they rely on 1-4.
// People who already have an account, or were added to a Team drive, never count toward 3 and 4, and never
// need 5, so a flood of made-up addresses can't lock them out of signing in.
// Returns { isNew, ipHash } when the email may be sent, or a refusal { status, errno, error, retry_after }.
const PER_ADDRESS_DAILY = 5;
export async function emailGuard(env, req, email, table, { captcha = null, needCaptcha = false } = {}) {
  const ip = clientIp(req);
  if (env.EMAIL_RL && ip) {
    try { if (!(await env.EMAIL_RL.limit({ key: "email:" + ip })).success) return refuse(429, "ERATE", "too many emails requested from this network; wait a minute", 60); } catch {}
  }
  const ipHash = await ipHashOf(ip);
  if (!env.DB) return { isNew: false, ipHash };
  const db = env.DB, now = Date.now();
  const day = await db.prepare(`SELECT COUNT(*) AS n, MIN(created) AS first FROM ${table} WHERE email=? AND new_addr<2 AND created>?`).bind(email, now - 86400_000).first();
  if (day.n >= PER_ADDRESS_DAILY) return refuse(429, "ERATE", "too many emails for this address today; try again tomorrow, or sign in with Google or GitHub", day.first + 86400_000 - now);
  if (await db.prepare("SELECT 1 FROM accounts WHERE email=?1 UNION ALL SELECT 1 FROM members WHERE email=?1 LIMIT 1").bind(email).first()) return { isNew: false, ipHash };

  const hour = now - 3600_000;
  const perIp = Number(env.NEW_EMAIL_PER_IP_HOURLY ?? 3);
  if (perIp && ipHash) {
    const r = await db.prepare(`SELECT COUNT(*) AS n, MIN(created) AS first FROM (
      SELECT created FROM links WHERE new_addr=1 AND ip_hash=?1 AND created>?2
      UNION ALL SELECT created FROM joins WHERE new_addr=1 AND ip_hash=?1 AND created>?2)`).bind(ipHash, hour).first();
    if (r.n >= perIp) {
      const wait = r.first + 3600_000 - now;
      return refuse(429, "ERATE", `too many new accounts requested from this network; try again in ${waitText(wait / 1000)}, or sign in with GitHub or Google`, wait / 1000);
    }
  }
  if (needCaptcha && env.TURNSTILE_SECRET) {
    const bad = await checkTurnstile(env, captcha, ip);
    if (bad) return bad;
  }
  // The deployment-wide cap counts per clock hour in signup_counts: one row read and incremented per new address.
  const max = Number(env.NEW_EMAIL_HOURLY ?? 500);
  if (max) {
    const h = Math.floor(now / 3600_000);
    const r = await db.prepare("INSERT INTO signup_counts(kind,hour,n) VALUES(?,?,1) ON CONFLICT(kind,hour) DO UPDATE SET n=n+1 RETURNING n").bind(table, h).first();
    if (r.n > max) {
      const wait = (h + 1) * 3600_000 - now;
      return refuse(429, "ERATE", `sign-ups are busy right now; try again in ${waitText(wait / 1000)}, or sign in with GitHub or Google`, wait / 1000);
    }
  }
  return { isNew: true, ipHash };
}

// Turnstile (Cloudflare's challenge) for sign-ups: the page renders the widget with TURNSTILE_SITEKEY and
// sends its token; siteverify checks it with TURNSTILE_SECRET. If siteverify can't be reached the sign-up
// is refused (fail closed) and the person is asked to try again.
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export async function checkTurnstile(env, token, ip) {
  token = typeof token === "string" ? token : "";
  if (!token || token.length > 2048) return refuse(400, "ECAPTCHA", "finish the human check on this page, then try again", 1);
  let j;
  try {
    const body = new FormData();
    body.append("secret", env.TURNSTILE_SECRET);
    body.append("response", token);
    if (ip) body.append("remoteip", ip);
    const r = await fetch(SITEVERIFY, { method: "POST", body, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error("siteverify " + r.status);
    j = await r.json();
  } catch (e) {
    log("error", "turnstile_unreachable", { error: String(e && e.message || e) });
    return refuse(503, "EUNAVAIL", "we couldn't run the human check right now; please try again in a moment", 30);
  }
  if (j && j.success) return null;
  log("info", "turnstile_failed", { codes: (j && j["error-codes"]) || [] });
  return refuse(400, "ECAPTCHA", "the human check didn't pass or has expired; complete it again, then try again", 1);
}

// Errors from Email Sending that mean "not now" (the account's daily quota, or a rate limit) become a
// 503 the person can understand, instead of an internal error. Returns null for any other error.
export function sendFailure(e) {
  const what = `${(e && e.code) || ""} ${(e && e.message) || e || ""}`;
  if (!/E_DAILY_LIMIT|DAILY_LIMIT|QUOTA|RATE_LIMIT|TOO_MANY|limit exceeded|rate limit|too many/i.test(what)) return null;
  const daily = /DAILY|QUOTA/i.test(what);
  log("error", "email_unavailable", { code: (e && e.code) || null });
  return refuse(503, "EUNAVAIL", "We can't send sign-in emails right now; please try again later.", daily ? 3600 : 120);
}

// Answers for a database that is momentarily overloaded (D1 queues are full): try again shortly.
export const isBusyError = (e) => /overloaded|too many requests queued|storage operation exceeded timeout/i.test(String(e && e.message || e));
export const busyAnswer = () => refusal(refuse(503, "EBUSY", "remoteSSD is busy right now; try again in a moment", 5));

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// The branded HTML email (sign-in and agent sign-up). `intro` and `extra` are HTML; escape anything a
// caller supplied with esc(). `button` is the label of the link button.
export function brandEmail({ intro, button, link, foot, extra = "" }) {
  return `<!doctype html><html><body style="margin:0;padding:32px 16px;background:#f6f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#15171f">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" cellpadding="0" cellspacing="0" style="max-width:440px;width:100%;background:#ffffff;border:1px solid #e3e4eb;border-radius:12px"><tr><td style="padding:32px">
<div style="font-size:22px;font-weight:700;letter-spacing:-0.5px;margin-bottom:20px">remote<span style="color:#15171f">SSD</span></div>
<p style="font-size:16px;line-height:1.5;margin:0 0 24px">${intro}</p>${extra}
<a href="${esc(link)}" style="display:inline-block;background:#1b1e2e;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:8px">${esc(button)}</a>
<p style="font-size:13px;line-height:1.5;color:#5b6074;margin:24px 0 0">${foot}</p>
<p style="font-size:12px;line-height:1.5;color:#8a8fa3;margin:16px 0 0;word-break:break-all">Or paste this address into your browser: ${esc(link)}</p>
</td></tr></table></td></tr></table></body></html>`;
}

export { esc as escapeHtml };

// Google and GitHub sign-in (src/oauth.js) sends no email, so emailGuard doesn't apply, but it can still create
// accounts, each with a free drive. Addresses that have no account yet are limited per network: at most
// NEW_OAUTH_PER_IP_HOURLY (default 100) an hour, counted in D1 from links rows marked new_addr=2 (the email
// limits count only new_addr=1, so the two never mix). People who already have an account are never limited.
// Returns { isNew, ipHash } or a refusal { status, errno, error, retry_after }.
export async function oauthGuard(env, req, email) {
  const ipHash = await ipHashOf(clientIp(req));
  const db = env.DB, now = Date.now();
  if (await db.prepare("SELECT 1 FROM accounts WHERE email=?1 UNION ALL SELECT 1 FROM members WHERE email=?1 LIMIT 1").bind(email).first()) return { isNew: false, ipHash };
  const perIp = Number(env.NEW_OAUTH_PER_IP_HOURLY ?? 100);
  if (perIp && ipHash) {
    const r = await db.prepare("SELECT COUNT(*) AS n, MIN(created) AS first FROM links WHERE new_addr=2 AND ip_hash=? AND created>?").bind(ipHash, now - 3600_000).first();
    if (r.n >= perIp) {
      const wait = r.first + 3600_000 - now;
      return refuse(429, "ERATE", `too many new accounts from this network; try again in ${waitText(wait / 1000)}`, wait / 1000);
    }
  }
  return { isNew: true, ipHash };
}
