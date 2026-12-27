// The forwarder serves the public hostnames while their zone is in a different Cloudflare account from the
// Workers that serve them. TARGETS maps each hostname to the origin of the Worker that serves it, e.g.
// {"app.example.com":"https://app.example.workers.dev"}. Each request goes to that origin with the public URL
// and the visitor's IP in headers that the target believes only with the shared FORWARD_SECRET
// (worker/src/forwarded.js). WebSocket upgrades pass through the same way.
// POST /__email with the secret sends one message through the send_email binding EMAIL, which works only in
// the account that holds the sending domain's zone (the "relay" EMAIL_MODE in worker/src/email.js).
import { FORWARD_HEADER, URL_HEADER, IP_HEADER } from "../../worker/src/forwarded.js";

const J = (b, status = 200) => Response.json(b, { status, headers: { "cache-control": "no-store" } });

async function same(given, secret) {
  if (!secret || !given) return false;
  const d = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([d(given), d(secret)]);
  let x = 0; for (let i = 0; i < a.length; i++) x |= a[i] ^ b[i];
  return x === 0;
}

async function email(req, env) {
  if (!(await same(req.headers.get(FORWARD_HEADER), env.FORWARD_SECRET))) return J({ ok: false, error: "forbidden" }, 403);
  const m = await req.json().catch(() => null);
  if (!m || !m.from || !m.to || !m.subject) return J({ ok: false, error: "from, to and subject are required" }, 400);
  const f = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(m.from);
  try {
    const r = await env.EMAIL.send({ from: f ? { name: f[1].replace(/^"|"$/g, ""), email: f[2] } : m.from, to: m.to, subject: m.subject, text: m.text, html: m.html });
    return J({ ok: true, id: r && r.messageId });
  } catch (e) {
    return J({ ok: false, code: e && e.code, error: String(e && e.message || e) }, 502);
  }
}

export function target(env, u) {
  let map = {};
  try { map = JSON.parse(env.TARGETS || "{}"); } catch {}
  const origin = map[u.hostname];
  return origin ? new URL(u.pathname + u.search, origin) : null;
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === "/__email" && req.method === "POST") return email(req, env);
    const to = target(env, u);
    if (!to) return new Response("not found\n", { status: 404 });
    const h = new Headers(req.headers);
    h.set(FORWARD_HEADER, env.FORWARD_SECRET || "");
    h.set(URL_HEADER, req.url);
    h.set(IP_HEADER, req.headers.get("cf-connecting-ip") || "");
    return fetch(new Request(to, { method: req.method, headers: h, body: req.body, redirect: "manual" }));
  },
};
