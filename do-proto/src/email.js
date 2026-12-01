// The email sender, behind one small interface: sendEmail(env, { to, subject, text, html }).
// EMAIL_MODE selects the sender:
//   "log"        (dev) writes the message, including the sign-in link, to the Worker log. Tests read it with `wrangler tail`.
//   "cloudflare" sends through Cloudflare Email Sending with the `send_email` binding named EMAIL,
//                from EMAIL_FROM (for example "remoteSSD <signin@remotessd.com>"). The domain must have
//                Email Sending enabled (wrangler email sending enable remotessd.com).
export async function sendEmail(env, msg) {
  const mode = env.EMAIL_MODE || "log";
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
      console.log(JSON.stringify({ emailSent: { to: msg.to, messageId: r && r.messageId } }));
      return { ok: true, mode, id: r && r.messageId };
    } catch (e) {
      console.log(JSON.stringify({ emailError: { to: msg.to, code: e && e.code, message: String(e && e.message || e) } }));
      throw e;
    }
  }
  throw new Error("unknown EMAIL_MODE " + mode);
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
