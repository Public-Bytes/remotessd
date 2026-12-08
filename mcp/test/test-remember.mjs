// Offline checks of the remembered sign-in: after one sign-in, a later /authorize in the same browser goes
// straight to the consent page; a session the drive rejects falls back to the sign-in page; "Use a different
// account" ends the session; consent never logs the session out. The drive Worker and the OAuth library are stubs.
//   node --import ./test/workers-stub.mjs test/test-remember.mjs
import assert from "node:assert/strict";

const kv = new Map();
const KV = { async get(k, o) { const v = kv.get(k); return v == null ? null : o === "json" ? JSON.parse(v) : v; },
  async put(k, v) { kv.set(k, String(v)); }, async delete(k) { kv.delete(k); } };
const calls = []; let live = new Set(), keys = 0;
const DRIVE = { async fetch(req) {
  const p = new URL(req.url).pathname, auth = (req.headers.get("authorization") || "").slice(7);
  calls.push(p);
  if (p === "/api/config") return Response.json({ signInWith: {} });
  if (p === "/api/auth/verify") { const s = "sess" + live.size + Math.random(); live.add(s); return Response.json({ session: s, drive: "d1", account: { email: "a@example.com" } }); }
  if (p === "/api/auth/logout") { live.delete(auth); return Response.json({ ok: true }); }
  if (!live.has(auth)) return Response.json({ errno: "EAUTH" }, { status: 401 });
  if (p === "/api/me") return Response.json({ ok: true });
  if (p === "/d/-/list") return Response.json({ entries: [] });
  if (p === "/api/keys") { keys++; return Response.json({ id: "k" + keys, key: "rssd_k", folder: "/" }); }
  return Response.json({}, { status: 404 });
} };
const details = { clientName: "Test client", clientDomain: "", redirectHost: "127.0.0.1", redirectIsLoopback: false };
const request = { clientId: "c1", redirectUri: "https://x.example/cb", state: "s", scope: [] };
const OAUTH_PROVIDER = {
  async parseAuthRequest() { return request; }, async describeConsent() { return details; },
  async beginConsent() { return { handle: "h1", headers: new Headers() }; },
  async approveConsent() { return { request, headers: new Headers() }; },
  async denyConsent() { return { headers: new Headers({ location: "https://x.example/cb?error=access_denied" }) }; },
  async completeAuthorization() { return { redirectTo: "https://x.example/cb?code=c" }; },
};
const env = { OAUTH_KV: KV, OAUTH_PROVIDER, DRIVE, PUBLIC_URL: "https://mcp.example.test" };
const { signin } = await import("../src/signin.js");

class Browser {
  jar = new Map();
  async go(path, init = {}) {
    const headers = new Headers(init.headers);
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const r = await signin(new Request("https://mcp.example.test" + path, { ...init, headers }), env);
    for (const c of r.headers.getSetCookie()) {
      const [kv1, ...attrs] = c.split("; "); const i = kv1.indexOf("=");
      if (attrs.includes("Max-Age=0")) this.jar.delete(kv1.slice(0, i)); else this.jar.set(kv1.slice(0, i), kv1.slice(i + 1));
    }
    return { status: r.status, html: await r.text(), headers: r.headers };
  }
  post(path, f) { return this.go(path, { method: "POST", body: new URLSearchParams(f) }); }
}
const field = (h, n) => (h.match(new RegExp(`name="${n}" value="([^"]*)"`)) || [])[1];
const ME = "__Host-rssd-me";

// First connect: full sign-in, then consent. The session stays open and a cookie remembers it.
const b = new Browser();
let r = await b.go("/authorize");
assert.match(r.html, /Email me a sign-in code/);
r = await b.post("/authorize/verify", { p: field(r.html, "p"), token: "t" });
assert.match(r.html, /Allow/);
assert.ok(b.jar.has(ME), "remember cookie set after sign-in");
r = await b.post("/authorize/consent", { handle: "h1", p: field(r.html, "p"), decision: "approve", where: "all", mode: "rw" });
assert.equal(r.status, 302);
assert.equal(keys, 1);
assert.ok(!calls.includes("/api/auth/logout"), "(d) consent does not log out");
console.log("PASS first connect signs in, consent keeps the session");

// (a) Second connect in the same browser: straight to consent, and the key is created.
r = await b.go("/authorize");
assert.match(r.html, /Allow/); assert.doesNotMatch(r.html, /sign-in code/);
r = await b.post("/authorize/consent", { handle: "h1", p: field(r.html, "p"), decision: "approve", where: "all", mode: "rw" });
assert.equal(r.status, 302); assert.equal(keys, 2);
assert.ok(!calls.includes("/api/auth/logout"));
console.log("PASS second connect goes straight to consent and creates the key");

// (c) "Use a different account" ends the session and shows the sign-in page for the same request.
r = await b.go("/authorize");
const sessionId = [...kv.keys()].find((k) => k.startsWith("rssd-me:"));
r = await b.post("/authorize/switch", { p: field(r.html, "p") });
assert.match(r.html, /Email me a sign-in code/);
assert.ok(calls.includes("/api/auth/logout") && live.size === 0, "drive session ended");
assert.ok(!kv.has(sessionId) && !b.jar.has(ME), "KV entry and cookie removed");
console.log("PASS use a different account logs out and shows sign-in");

// (b) A remembered session the drive rejects falls back to sign-in and clears the cookie.
r = await b.post("/authorize/verify", { p: field(r.html, "p"), token: "t" });
assert.ok(b.jar.has(ME));
live = new Set();
r = await b.go("/authorize");
assert.match(r.html, /Email me a sign-in code/);
assert.ok(!b.jar.has(ME) && ![...kv.keys()].some((k) => k.startsWith("rssd-me:")), "dead session dropped");
console.log("PASS a session the drive rejects falls back to sign-in and clears the cookie");
