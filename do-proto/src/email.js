// The email sender, behind one small interface: sendEmail(env, { to, subject, text, html }).
// EMAIL_MODE selects the sender:
//   "log"        (dev) writes the message, including the sign-in link, to the Worker log. Tests read it with `wrangler tail`.
//   "cloudflare" sends through Cloudflare Email Sending with the `send_email` binding named EMAIL,
//                from EMAIL_FROM (for example "remoteSSD <signin@remotessd.com>"). The domain must have
//                Email Sending enabled (wrangler email sending enable remotessd.com).
import { log, count, emailId } from "./obs.js";

export async function sendEmail(env, msg) {
  const mode = env.EMAIL_MODE || "log";
  count("emails");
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
  throw new Error("unknown EMAIL_MODE " + mode);
}

// Abuse guards for the emails anyone can trigger (sign-in links and agent sign-ups). Each email costs
// money (Cloudflare Email Sending, $0.35 per 1,000 past the included 3,000 a month) and D1 rows.
// 1. Per network: the optional rate-limit binding EMAIL_RL (per Cloudflare location, approximate).
// 2. Per address: at most PER_ADDRESS_DAILY of each kind a day (on top of the hourly limits), which
//    bounds what one account can cost in emails to about $0.11 a month.
// 3. For addresses that have no account yet: at most NEW_EMAIL_HOURLY (default 100) emails an hour
//    over the whole deployment, counted in D1. Existing accounts are held to their per-address limit
//    only, so a flood of sign-ups for made-up addresses can't lock people out of signing in.
// Returns null when the email may be sent, or a reason.
const PER_ADDRESS_DAILY = 5;
export async function emailGuard(env, req, email, table) {
  const ip = req.headers.get("cf-connecting-ip") || "";
  if (env.EMAIL_RL && ip) {
    try { if (!(await env.EMAIL_RL.limit({ key: "email:" + ip })).success) return "too many emails requested from this network; wait a minute"; } catch {}
  }
  if (!env.DB) return null;
  const day = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE email=? AND created>?`).bind(email, Date.now() - 86400_000).first()).n;
  if (day >= PER_ADDRESS_DAILY) return "too many emails for this address today; try again tomorrow";
  const max = Number(env.NEW_EMAIL_HOURLY || 100);
  if (!max || await env.DB.prepare("SELECT 1 FROM accounts WHERE email=?").bind(email).first()) return null;
  const n = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE created>?`).bind(Date.now() - 3600_000).first()).n;
  return n >= max ? "sign-ups are busy right now; try again in a few minutes" : null;
}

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
