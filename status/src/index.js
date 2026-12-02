// remoteSSD status page: probes GET /__health of each deployment in TARGETS and lists the incidents in
// INCIDENTS. No storage: a probe result is cached for CACHE_SECONDS per Cloudflare location, so visits
// can't turn into a flood of probes.
//   TARGETS    JSON [{ "name": "App and drives", "url": "https://app.example.com" }]
//              Optional per target: "path" (default /__health, which must answer {"ok":true}; any other path
//              only needs a 2xx answer) and "service", the name of a service binding to probe through.
//              A Worker can't fetch another Worker of the same account on workers.dev (error 1042), so a
//              workers.dev target needs a service binding; a custom domain on another zone needs none.
//   INCIDENTS  JSON [{ "date": "2026-12-01", "title": "...", "status": "resolved", "body": "..." }], newest first
// GET /         the page
// GET /api      the same as JSON, for scripts and other monitors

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
  const res = { name: t.name, up, code, ms: Date.now() - t0, checked: new Date().toISOString() };
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(res), { headers: { "cache-control": `max-age=${ttl}` } })));
  return res;
}

function page(results, incidents) {
  const all = results.every((r) => r.up);
  const rows = results.map((r) => `<li><span class="dot ${r.up ? "up" : "down"}"></span><b>${esc(r.name)}</b><span class="st">${r.up ? "Operational" : "Down"}</span><small>${r.up ? r.ms + " ms" : "HTTP " + (r.code || "no answer")}</small></li>`).join("");
  const inc = incidents.length ? incidents.map((i) => `<article><h3>${esc(i.title)}</h3><p class="meta">${esc(i.date)} · ${esc(i.status || "")}</p>${i.body ? `<p>${esc(i.body)}</p>` : ""}</article>`).join("") : "<p class=\"meta\">No incidents reported.</p>";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>remoteSSD status</title>
<style>:root{--bg:#f6f6f8;--fg:#15171f;--mut:#5b6074;--card:#fff;--line:#e3e4eb;--up:#1f9d55;--down:#d64545}
@media(prefers-color-scheme:dark){:root{--bg:#111318;--fg:#e8e9ee;--mut:#9aa0b3;--card:#1a1d25;--line:#2a2e3a}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:640px;margin:0 auto;padding:40px 16px}h1{font-size:22px;margin:0 0 24px}h2{font-size:16px;margin:32px 0 12px}
.banner{padding:16px;border-radius:10px;color:#fff;font-weight:600;background:${all ? "var(--up)" : "var(--down)"}}
ul{list-style:none;padding:0;margin:16px 0;background:var(--card);border:1px solid var(--line);border-radius:10px}
li{display:flex;align-items:center;gap:10px;padding:14px 16px;border-top:1px solid var(--line)}li:first-child{border-top:0}
.st{margin-left:auto}small,.meta{color:var(--mut);font-size:13px}.dot{flex:none;width:10px;height:10px;border-radius:50%}small{white-space:nowrap}.up{background:var(--up)}.down{background:var(--down)}
article{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin-bottom:10px}article h3{margin:0;font-size:15px}article p{margin:4px 0}</style>
<main><h1>remoteSSD status</h1><div class="banner">${all ? "All systems operational" : "Some systems are down"}</div><ul>${rows}</ul>
<h2>Recent incidents</h2>${inc}<p class="meta">Checked ${esc(results[0] ? results[0].checked.slice(0, 16).replace("T", " ") + " UTC" : "")}. Checks run at most once a minute.</p></main></html>`;
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (u.pathname !== "/" && u.pathname !== "/api") return new Response("not found", { status: 404 });
    const targets = parse(env.TARGETS, []).filter((t) => t && t.url && t.name);
    const incidents = parse(env.INCIDENTS, []).slice(0, 10);
    const ttl = Number(env.CACHE_SECONDS) || 60;
    const results = await Promise.all(targets.map((t) => probe(t, ttl, env, ctx)));
    if (u.pathname === "/api") return Response.json({ up: results.every((r) => r.up), services: results, incidents }, { headers: { "cache-control": "no-store", "access-control-allow-origin": "*" } });
    return new Response(page(results, incidents), { status: results.every((r) => r.up) ? 200 : 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  },
};
