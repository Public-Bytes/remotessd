// The sign-in code email: a branded layout with the code large and first, a plain-text twin, and the code in the
// subject so it shows in notifications. Colors switch with prefers-color-scheme; the .dk classes only apply in dark mode.
// An agent's free-text name as it appears in the agent sign-up email: letters, digits, spaces and . _ ( ) - only,
// so it can't carry markup, links or punctuation tricks into an email that comes from our address.
export const mailName = (name) => String(name).replace(/[^\p{L}\p{N} ._()-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40) || "An agent";
const ICON = "https://app.remotessd.com/mail-icon.png";
export function codeEmail(code) {
  const note = "This code works once. If you didn't ask for it, you can ignore this email. Nobody can sign in without the code.";
  return {
    subject: `${code} is your remoteSSD sign-in code`,
    text: `Your remoteSSD sign-in code is ${code}\n\nEnter it on the sign-in page to finish signing in to your drive. It expires in 15 minutes.\n\n${note}\n\nremoteSSD, remotessd.com\n`,
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>Your remoteSSD sign-in code</title>
<style>@media (prefers-color-scheme:dark){.dk-bg{background:#0e1018!important}.dk-card{background:#161925!important;border-color:#272b3b!important}.dk-ink{color:#f1f2f6!important}.dk-mute{color:#a3a8bb!important}.dk-box{background:#1d2130!important;border-color:#272b3b!important;color:#f1f2f6!important}.dk-rule{border-color:#272b3b!important}}
@media (max-width:480px){.pad{padding:24px 20px!important}.dk-box{font-size:30px!important;letter-spacing:8px!important}}</style></head>
<body class="dk-bg" style="margin:0;padding:0;background:#f6f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#15171f">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">Your code is ${code}. It expires in 15 minutes.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="dk-bg" style="background:#f6f6f8"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" cellpadding="0" cellspacing="0" style="max-width:460px;width:100%"><tr><td>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px 4px"><tr>
<td style="padding-right:10px"><img src="${ICON}" width="36" height="36" alt="" style="display:block;border-radius:9px"></td>
<td class="dk-ink" style="font-size:22px;font-weight:700;letter-spacing:-0.5px;color:#15171f">remoteSSD</td></tr></table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="dk-card" style="background:#ffffff;border:1px solid #e3e4eb;border-radius:14px"><tr><td class="pad" style="padding:32px">
<h1 class="dk-ink" style="font-size:22px;line-height:1.3;font-weight:700;letter-spacing:-0.3px;margin:0 0 8px;color:#15171f">Your sign-in code</h1>
<p class="dk-mute" style="font-size:16px;line-height:1.55;margin:0 0 24px;color:#5b6074">Enter this code on the sign-in page to finish signing in to your remoteSSD drive. It expires in 15 minutes.</p>
<div class="dk-box" style="background:#f0f1f5;border:1px solid #e3e4eb;border-radius:12px;padding:18px 0 18px 12px;margin:0 0 28px;text-align:center;font:700 34px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:12px;color:#15171f">${code}</div>
<p class="dk-mute dk-rule" style="font-size:13px;line-height:1.55;color:#5b6074;margin:0;padding-top:20px;border-top:1px solid #e3e4eb">${note}</p>
</td></tr></table>
<p class="dk-mute" style="font-size:12px;line-height:1.6;color:#8a8fa3;text-align:center;margin:20px 0 0">remoteSSD<br><a href="https://remotessd.com" style="color:#8a8fa3">remotessd.com</a></p>
</td></tr></table></td></tr></table></body></html>`,
  };
}
