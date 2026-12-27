// Shared look for the HTML pages the Workers render themselves (MCP sign-in and consent, the emailed-link
// landing page, the desktop app's sign-in code, the billing return page). It copies the web app's sign-in
// card: the same colour tokens (light and dark follow the system setting), logo, buttons, inputs and the
// bordered radio options of the agent approval page, so these pages look like the rest of the product.
// `card(title, body, opts)` returns the whole document; `body` is trusted HTML built by the caller.
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const LOGO = `<svg class="logo" viewBox="0 0 696 96" role="img" aria-label="remoteSSD"><defs><mask id="rssd-cut" maskUnits="userSpaceOnUse" x="90" y="10" width="80" height="50"><rect x="90" y="10" width="80" height="50" fill="#fff"/><rect x="90" y="28.57" width="29" height="2.4" rx="1.2" fill="#000"/><rect x="90" y="34.57" width="24.5" height="2.4" rx="1.2" fill="#000"/><rect x="130.5" y="45.97" width="2.2" height="6" rx="1.1" fill="#000"/></mask></defs><g transform="scale(3) translate(-102 -18)"><path mask="url(#rssd-cut)" fill="var(--logo-mark)" d="M110 49 H144 A9 9 0 0 0 145 31 A13 13 0 0 0 120 27 A12 12 0 0 0 110 49 Z"/><g fill="#F2B13B">${[113.57, 116.97, 120.37, 123.77, 127.17, 133.97, 137.37, 140.77].map((x) => `<rect x="${x}" y="44.37" width="2.1" height="4.64" rx="0.6"/>`).join("")}</g></g><text x="186" y="93" textLength="510" lengthAdjust="spacing" fill="currentColor" font-family="Lexend, sans-serif" font-weight="600" font-size="100" letter-spacing="-2">remoteSSD</text></svg>`;

export const CSS = `:root{--font:-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",Roboto,"Helvetica Neue",sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
--bg:#f6f6f8;--surface:#fff;--surface-2:#f0f1f5;--ink:#15171f;--ink-2:#5b6074;--ink-3:#8a8fa3;--line:#e3e4eb;--brand:#1b1e2e;--on-brand:#fff;--accent:#f2b13b;
--danger:#c2372b;--danger-bg:#fdecea;--warn-bg:#fff6e3;--focus:0 0 0 3px rgba(242,177,59,.45);--shadow:0 1px 2px rgba(20,22,35,.06),0 8px 24px rgba(20,22,35,.06);--logo-mark:#1b1e2e;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#0b0b0c;--surface:#141415;--surface-2:#1c1c1e;--ink:#ededed;--ink-2:#a1a1a6;--ink-3:#6e6e73;--line:#2a2a2d;--brand:#ededed;--on-brand:#111112;
--danger:#ff6b5e;--danger-bg:#2a1614;--warn-bg:#24200f;--focus:0 0 0 3px rgba(255,255,255,.22);--shadow:0 1px 2px rgba(0,0,0,.5),0 8px 24px rgba(0,0,0,.4);--logo-mark:#fff;color-scheme:dark}}
*{box-sizing:border-box}[hidden]{display:none!important}html,body{margin:0;min-height:100%}
body{background:var(--bg);color:var(--ink);font:400 14px/1.5 var(--font);-webkit-font-smoothing:antialiased;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:24px 16px}
main{width:100%;max-width:420px;padding:32px;background:var(--surface);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);display:flex;flex-direction:column;gap:18px}
@media (max-width:480px){main{padding:24px 20px}}
.logo{display:block;height:26px;width:auto;margin:0 auto 6px;color:var(--ink)}
h1{font-size:20px;font-weight:600;letter-spacing:-.01em;line-height:1.3;margin:0;overflow-wrap:anywhere}
p{margin:0}a{color:inherit}strong{font-weight:600}form{display:flex;flex-direction:column;gap:18px;margin:0}
.muted{color:var(--ink-2)}.tiny{font-size:12px;color:var(--ink-3)}
.warn{background:var(--warn-bg);border:1px solid color-mix(in srgb,var(--accent) 45%,var(--line));border-radius:8px;padding:10px 12px}
.error{background:var(--danger-bg);color:var(--danger);border-radius:8px;padding:10px 12px}
label.field{display:flex;flex-direction:column;gap:6px;font-size:12.5px;font-weight:500;color:var(--ink-2)}
input[type=email],input[type=text],input:not([type]),select{font:400 14px var(--font);color:var(--ink);background:var(--surface);border:1px solid var(--line);border-radius:7px;height:38px;padding:0 12px;width:100%;min-width:0}
input:focus,select:focus{outline:none;border-color:var(--accent);box-shadow:var(--focus)}
input.code{font:600 22px/1 var(--mono);letter-spacing:.3em;text-align:center;height:52px}
button,.btn{font:500 14px/1 var(--font);border-radius:7px;border:1px solid var(--line);background:var(--surface);color:var(--ink);padding:0 14px;height:40px;cursor:pointer;
display:inline-flex;align-items:center;justify-content:center;gap:8px;white-space:nowrap;text-decoration:none;width:100%}
button:hover:not(:disabled),.btn:hover{background:var(--surface-2)}button:disabled{opacity:.5;cursor:default}
.primary{background:var(--brand);color:var(--on-brand);border-color:transparent}.primary:hover:not(:disabled){background:var(--brand);filter:brightness(1.12)}
:focus-visible{outline:none;box-shadow:var(--focus)}
.stack{display:flex;flex-direction:column;gap:10px}.actions{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.or{display:flex;align-items:center;gap:12px;color:var(--ink-3);font-size:13px}.or::before,.or::after{content:"";flex:1;height:1px;background:var(--line)}
.bigcode{font:600 26px/1 var(--mono);letter-spacing:.12em;text-align:center;padding:16px 12px;border:1px solid var(--line);border-radius:8px;background:var(--surface-2)}
fieldset{border:0;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;min-width:0}
legend{font-size:13px;font-weight:500;color:var(--ink-2);margin-bottom:8px;padding:0}
.opt{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;cursor:pointer;font-size:14px}
.opt:has(input:checked){border-color:var(--accent);background:var(--warn-bg)}
.opt input[type=radio]{width:16px;height:16px;margin:2px 0 0;accent-color:var(--accent);flex:none}.opt .tiny{display:block;margin-top:2px}
.opt-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:8px}
.center{text-align:center}`;

export function card(title, body, { status = 200, headers, icon = "/icon.svg", head = "" } = {}) {
  const h = new Headers(headers);
  if (!h.has("content-type")) h.set("content-type", "text/html; charset=utf-8");
  if (!h.has("cache-control")) h.set("cache-control", "no-store");
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><link rel="icon" href="${esc(icon)}" type="image/svg+xml"><style>${CSS}</style>${head}</head>
<body><main>${LOGO}${body}</main></body></html>`, { status, headers: h });
}
