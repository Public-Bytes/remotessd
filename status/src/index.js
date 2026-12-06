// remoteSSD status page: probes GET /__health of each deployment in TARGETS and lists the incidents in
// INCIDENTS. No storage: a probe result is cached for CACHE_SECONDS per Cloudflare location, so visits
// can't turn into a flood of probes.
//   TARGETS    JSON [{ "name": "App and drives", "url": "https://app.example.com" }]
//              Optional per target: "path" (default /__health, which must answer {"ok":true}; any other path
//              only needs a 2xx answer), "about" (one line shown under the name) and "service", the name of a service binding to probe through.
//              A Worker can't fetch another Worker of the same account on workers.dev (error 1042), so a
//              workers.dev target needs a service binding; a custom domain on another zone needs none.
//   INCIDENTS  JSON [{ "date": "2026-12-01", "title": "...", "status": "resolved", "body": "..." }], newest first
// GET /         the page
// GET /api      the same as JSON, for scripts and other monitors
// GET /favicon.*, /apple-touch-icon.png, /fonts/*.woff2   the website's files (SITE_URL), cached for a day

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const parse = (s, d) => { try { return JSON.parse(s || ""); } catch { return d; } };

async function probe(t, ttl, env, ctx) {
  const path = t.path || "/__health";
  const url = new URL(path, t.url).toString();
  const via = t.service && env[t.service] ? env[t.service] : null;
  const cache = caches.default, key = new Request("https://status-cache.invalid/" + encodeURIComponent((t.service || "") + " " + url));
  const hit = await cache.match(key);
  if (hit) return hit.json();
  const t0 = Date.now();
  let up = false, code = 0;
  try {
    const init = { signal: AbortSignal.timeout(5000), headers: { "user-agent": "remotessd-status" } };
    const r = via ? await via.fetch(url, init) : await fetch(url, init);
    code = r.status;
    up = r.ok && (path !== "/__health" || (await r.json().catch(() => ({}))).ok === true);
  } catch {}
  const res = { name: t.name, about: t.about, up, code, ms: Date.now() - t0, checked: new Date().toISOString() };
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(res), { headers: { "cache-control": `max-age=${ttl}` } })));
  return res;
}

// The site's cloud mark (remotessd-site src/components/Logo.astro); the cloud takes the text color.
const LOGO = `<svg width="38" height="23" viewBox="101.9 17.9 52.6 32.1" aria-hidden="true"><mask id="c" maskUnits="userSpaceOnUse" x="90" y="10" width="80" height="50"><rect x="90" y="10" width="80" height="50" fill="#fff"/><rect x="90" y="28.57" width="29" height="2.4" rx="1.2" fill="#000"/><rect x="90" y="34.57" width="24.5" height="2.4" rx="1.2" fill="#000"/><rect x="130.5" y="45.97" width="2.2" height="6" rx="1.1" fill="#000"/></mask><path mask="url(#c)" fill="currentColor" d="M110 49 H144 A9 9 0 0 0 145 31 A13 13 0 0 0 120 27 A12 12 0 0 0 110 49 Z"/><g fill="#F2B13B"><rect x="113.57" y="44.37" width="2.1" height="4.64" rx="0.6"/><rect x="116.97" y="44.37" width="2.1" height="4.64" rx="0.6"/><rect x="120.37" y="44.37" width="2.1" height="4.64" rx="0.6"/><rect x="123.77" y="44.37" width="2.1" height="4.64" rx="0.6"/><rect x="127.17" y="44.37" width="2.1" height="4.64" rx="0.6"/><rect x="133.97" y="44.37" width="2.1" height="4.64" rx="0.6"/><rect x="137.37" y="44.37" width="2.1" height="4.64" rx="0.6"/><rect x="140.77" y="44.37" width="2.1" height="4.64" rx="0.6"/></g></svg>`;

// Favicons and fonts come from the website (SITE_URL), so the page carries the same brand files.
const ASSETS = ["/favicon.ico", "/favicon.svg", "/favicon-32.png", "/apple-touch-icon.png", "/fonts/geist.woff2", "/fonts/geist-mono.woff2", "/fonts/lexend.woff2"];

function page(results, incidents, site) {
  const all = results.every((r) => r.up), down = results.filter((r) => !r.up).length;
  const checked = results[0] ? results[0].checked : new Date().toISOString();
  const rows = results.map((r) => `<li><div class="svc"><b>${esc(r.name)}</b>${r.about ? `<span>${esc(r.about)}</span>` : ""}</div>
<span class="ms">${r.up ? r.ms + " ms" : "HTTP " + (r.code || "no answer")}</span><span class="pill ${r.up ? "up" : "down"}"><i></i>${r.up ? "Operational" : "Down"}</span></li>`).join("");
  const inc = incidents.length ? `<ul class="inc">${incidents.map((i) => `<li><div class="svc"><b>${esc(i.title)}</b>${i.body ? `<span>${esc(i.body)}</span>` : ""}</div><span class="ms">${esc(i.date)}</span>${i.status ? `<span class="pill ${i.status === "resolved" ? "up" : "down"}"><i></i>${esc(i.status.charAt(0).toUpperCase() + i.status.slice(1))}</span>` : ""}</li>`).join("")}</ul>`
    : `<div class="empty">No incidents reported.</div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${all ? "All systems operational" : down + " down"} | remoteSSD status</title><meta name="description" content="Live status of the remoteSSD app, API and drives.">
<meta http-equiv="refresh" content="60"><meta name="theme-color" content="#0b0c14">
<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="preload" href="/fonts/geist.woff2" as="font" type="font/woff2" crossorigin><link rel="preload" href="/fonts/lexend.woff2" as="font" type="font/woff2" crossorigin>
<style>
@font-face{font-family:Geist;src:url(/fonts/geist.woff2) format("woff2");font-weight:100 900;font-display:swap}
@font-face{font-family:"Geist Mono";src:url(/fonts/geist-mono.woff2) format("woff2");font-weight:100 900;font-display:swap}
@font-face{font-family:Lexend;src:url(/fonts/lexend.woff2) format("woff2");font-weight:600;font-display:block}
:root{--bg:#fff;--soft:#fafafa;--ink:#0b0c14;--ink2:#3d404c;--muted:#6b6e7b;--line:#ebebef;--strong:#dcdde2;--ok:#1a7f4b;--okw:#e9f6ef;--bad:#9b2c1f;--badw:#fbe9e7;--btn:#0b0c14;--btnink:#fff;
--shadow:0 1px 1px rgb(11 12 20/.03),0 8px 24px -8px rgb(11 12 20/.08);color-scheme:light}
@media(prefers-color-scheme:dark){:root{--bg:#0b0c14;--soft:#0f111a;--ink:#ededf0;--ink2:#b6b9c5;--muted:#868a99;--line:#1d2030;--strong:#2a2e40;--ok:#5cc98c;--okw:#10261a;--bad:#f3a99d;--badw:#2e1715;--btn:#ededf0;--btnink:#0b0c14;
--shadow:0 1px 1px rgb(0 0 0/.3),0 8px 24px -8px rgb(0 0 0/.5);color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 Geist,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased;min-height:100vh;display:flex;flex-direction:column}
a{color:inherit}header{position:sticky;top:0;z-index:1;background:color-mix(in srgb,var(--bg) 85%,transparent);backdrop-filter:blur(10px);border-bottom:1px solid var(--line)}
.bar{max-width:75rem;margin:0 auto;height:56px;padding:0 24px;display:flex;align-items:center;gap:12px}
.logo{display:flex;align-items:center;gap:8px;text-decoration:none;font:600 18px/1 Lexend,Geist,sans-serif;letter-spacing:-.01em}
.tag{color:var(--muted);font-size:14px;padding-left:12px;border-left:1px solid var(--strong)}
.bar nav{margin-left:auto;display:flex;align-items:center;gap:20px;font-size:14px}.bar nav a{text-decoration:none;color:var(--ink2)}.bar nav a:hover{color:var(--ink)}
.bar nav a.btn{background:var(--btn);color:var(--btnink);padding:8px 14px;border-radius:8px;font-weight:500}
main{flex:1;width:100%;max-width:46rem;margin:0 auto;padding:72px 24px 48px}
.hero{display:flex;align-items:center;gap:18px;margin-bottom:12px}
.beacon{flex:none;width:44px;height:44px;border-radius:50%;display:grid;place-items:center;background:var(--okw);color:var(--ok)}.beacon.down{background:var(--badw);color:var(--bad)}
.beacon i{width:14px;height:14px;border-radius:50%;background:currentColor;box-shadow:0 0 0 0 currentColor;animation:pulse 2.4s infinite}
@keyframes pulse{0%{box-shadow:0 0 0 0 color-mix(in srgb,currentColor 45%,transparent)}70%,100%{box-shadow:0 0 0 12px transparent}}
@media(prefers-reduced-motion:reduce){.beacon i{animation:none}}
h1{margin:0;font-size:clamp(28px,5vw,40px);line-height:1.1;letter-spacing:-.035em;font-weight:600}
.sub{margin:0 0 48px 62px;color:var(--muted);font-size:14px}
h2{font-size:13px;font-weight:500;letter-spacing:.02em;text-transform:uppercase;color:var(--muted);margin:0 0 12px;font-family:"Geist Mono",ui-monospace,monospace}
ul{list-style:none;margin:0 0 48px;padding:0;border:1px solid var(--line);border-radius:10px;background:var(--bg);box-shadow:var(--shadow);overflow:hidden}
li{display:flex;align-items:center;gap:16px;padding:16px 20px;border-top:1px solid var(--line)}li:first-child{border-top:0}
.svc{flex:1;min-width:0;display:flex;flex-direction:column}.svc b{font-weight:500}.svc span{color:var(--muted);font-size:13px}
.ms{font:13px "Geist Mono",ui-monospace,monospace;color:var(--muted);white-space:nowrap}
.pill{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:500;padding:3px 10px;border-radius:999px;background:var(--okw);color:var(--ok);white-space:nowrap}.pill.down{background:var(--badw);color:var(--bad)}
.pill i{width:6px;height:6px;border-radius:50%;background:currentColor}
.empty{margin:0 0 48px;padding:28px 20px;border:1px dashed var(--strong);border-radius:10px;color:var(--muted);text-align:center;font-size:14px;background:var(--soft)}
footer{border-top:1px solid var(--line)}footer .bar{height:auto;padding:24px;color:var(--muted);font-size:13px;flex-wrap:wrap}
footer a{text-decoration:none}footer a:hover{color:var(--ink)}footer nav{margin-left:auto;display:flex;gap:20px}
@media(max-width:640px){header nav a:not(.btn){display:none}.bar{padding:0 16px}main{padding-left:16px;padding-right:16px}main{padding-top:48px}.sub{margin-left:0;margin-top:12px}.hero{gap:14px}li{flex-wrap:wrap;gap:8px 12px;padding:14px 16px}.svc{flex-basis:100%}}
</style></head><body>
<header><div class="bar"><a class="logo" href="${esc(site)}">${LOGO}remoteSSD</a><span class="tag">Status</span>
<nav><a href="${esc(site)}/docs">Docs</a><a href="${esc(site)}/security">Security</a><a class="btn" href="https://app.remotessd.com">Open app</a></nav></div></header>
<main><div class="hero"><div class="beacon${all ? "" : " down"}"><i></i></div><h1>${all ? "All systems operational" : down === results.length ? "remoteSSD is down" : "Some systems are down"}</h1></div>
<p class="sub">Checked <time datetime="${esc(checked)}">${esc(checked.slice(11, 16))} UTC</time>. This page checks again every minute.</p>
<h2>Services</h2><ul>${rows}</ul>
<h2>Incidents</h2>${inc}</main>
<footer><div class="bar"><span>&copy; remoteSSD</span><nav><a href="${esc(site)}">remotessd.com</a><a href="/api">JSON for monitors</a></nav></div></footer>
<script>for(const t of document.querySelectorAll("time"))t.textContent=new Date(t.dateTime).toLocaleTimeString([],{hour:"numeric",minute:"2-digit",timeZoneName:"short"})</script>
</body></html>`;
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    const site = String(env.SITE_URL || "https://remotessd.com").replace(/\/+$/, "");
    if (ASSETS.includes(u.pathname)) {
      const r = await fetch(site + u.pathname, { cf: { cacheEverything: true, cacheTtl: 86400 } });
      if (!r.ok) return new Response("not found", { status: 404 });
      return new Response(r.body, { headers: { "content-type": r.headers.get("content-type") || "application/octet-stream", "cache-control": "public, max-age=86400" } });
    }
    if (u.pathname !== "/" && u.pathname !== "/api") return new Response("not found", { status: 404 });
    const targets = parse(env.TARGETS, []).filter((t) => t && t.url && t.name);
    const incidents = parse(env.INCIDENTS, []).slice(0, 10);
    const ttl = Number(env.CACHE_SECONDS) || 60;
    const results = await Promise.all(targets.map((t) => probe(t, ttl, env, ctx)));
    if (u.pathname === "/api") return Response.json({ up: results.every((r) => r.up), services: results, incidents }, { headers: { "cache-control": "no-store", "access-control-allow-origin": "*" } });
    return new Response(page(results, incidents, site), { status: results.every((r) => r.up) ? 200 : 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  },
};
