// End-to-end test of OAuth sign-in on the MCP server, with this script as the OAuth client (no AI model).
// Reads the sign-in links from the drive Worker's dev-mode log (wrangler tail), so the drive must run with
// EMAIL_MODE=log. Needs: MCP_URL (https://<mcp worker>), DRIVE_URL, DRIVE_WORKER (name, for wrangler tail),
// TEST_EMAIL (default oauth-test@example.com; at most 5 sign-in links per address per hour), TURNSTILE_TOKEN
// (default: Cloudflare's test token, accepted by the test secret).
// With TEST_KEY (the drive Worker's secret) set, the test sends no email and needs no log: it asks the drive
// Worker for the same link the sign-in page would email (x-test-key returns it), so it also runs against a
// deployment that sends real email (staging).
//   node test/oauth-test.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

const { MCP_URL, DRIVE_URL, DRIVE_WORKER } = process.env;
const EMAIL = process.env.TEST_EMAIL || "oauth-test@example.com";
const REDIRECT = "http://127.0.0.1:9876/callback";
let failed = 0;
const ok = (cond, name, extra = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? "  " + String(extra).slice(0, 300) : ""}`); if (!cond) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64url = (b) => Buffer.from(b).toString("base64url");

// ---- the drive's log, where dev mode writes each sign-in email
let log = "";
// Only the sign-in emails are asked for (a server-side filter): an unfiltered tail drops events when
// requests come in bursts.
const TEST_KEY = process.env.TEST_KEY;
const tail = TEST_KEY ? null : spawn("npx", ["wrangler@4", "tail", DRIVE_WORKER, "--format", "json", "--search", "sign-in link"], { stdio: ["ignore", "pipe", "pipe"] });
tail?.stdout.on("data", (d) => { log += d; });
tail?.stderr.on("data", (d) => { log += d; });
const tails = tail ? [tail] : [];
// TEST_KEY mode: the sign-in link for `next` (or a plain one), straight from the drive Worker.
async function testLink(next) {
  const r = await fetch(`${DRIVE_URL}/api/auth/request`, { method: "POST", headers: { "content-type": "application/json", "x-test-key": TEST_KEY },
    body: JSON.stringify({ email: EMAIL, next, captcha: process.env.TURNSTILE_TOKEN || "XXXX.DUMMY.TOKEN.XXXX" }) });
  const j = await r.json();
  if (!j.testLink) throw new Error("no testLink: " + JSON.stringify(j));
  return j.testLink;
}
const seen = new Set();
async function nextLink(re) {
  for (let i = 0; i < 60; i++) {
    for (const m of log.matchAll(re)) if (!seen.has(m[0])) { seen.add(m[0]); return m[0]; }
    await sleep(1000);
  }
  (await import("node:fs")).writeFileSync("/tmp/oauth-test-tail.log", log);
  throw new Error("no sign-in link in the log after 60 s (log saved to /tmp/oauth-test-tail.log)");
}
const VERIFY_RE = /https:\/\/[^\s"\\]+\/authorize\/verify\?p=[0-9a-f]+&token=[A-Za-z0-9_-]+/g;
const DIRECT_RE = /https:\/\/[^\s"\\]+\/(?:api\/auth\/verify|signin)\?token=[A-Za-z0-9_-]+/g;

// ---- a tiny browser: cookies per origin, no automatic redirects
class Browser {
  constructor(ua) { this.jar = new Map(); this.ua = ua; }
  async go(url, init = {}) {
    const headers = new Headers(init.headers);
    if (this.ua) headers.set("user-agent", this.ua);
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const r = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(";"); const i = kv.indexOf("=");
      const maxAge = (c.match(/max-age=(-?\d+)/i) || [])[1];
      if (maxAge !== undefined && Number(maxAge) <= 0) this.jar.delete(kv.slice(0, i)); else this.jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return r;
  }
  post(url, fields) { return this.go(url, { method: "POST", body: new URLSearchParams(fields) }); }
}
const field = (html, name) => (html.match(new RegExp(`name="${name}" value="([^"]*)"`)) || [])[1];

// ---- discovery
async function discover() {
  const r = await fetch(`${MCP_URL}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) });
  const wa = r.headers.get("www-authenticate") || "";
  ok(r.status === 401 && /resource_metadata="/.test(wa), "discovery: unauthenticated /mcp gets 401 with resource_metadata", wa);
  const prmUrl = wa.match(/resource_metadata="([^"]+)"/)[1];
  const prm = await (await fetch(prmUrl)).json();
  ok(prm.resource === `${MCP_URL}/mcp` && prm.authorization_servers?.length === 1, "discovery: RFC 9728 protected resource metadata", JSON.stringify(prm));
  const as = await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  ok(as.issuer === prm.authorization_servers[0] && as.registration_endpoint && as.code_challenge_methods_supported?.includes("S256"),
    "discovery: RFC 8414 authorization server metadata (registration endpoint, S256)", as.registration_endpoint);
  return { prm, as };
}

async function register(as, name) {
  const r = await fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }) });
  const c = await r.json();
  ok(r.status === 201 && c.client_id, `DCR (RFC 7591): registered "${name}"`, c.client_id);
  return c;
}

// The authorization code flow with PKCE, through the email-link sign-in and the consent page.
async function authorize(as, prm, client, { where = "all", folder = "", mode = "rw", decision = "approve", checks = false, phone = false } = {}) {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(12));
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge,
    code_challenge_method: "S256", state, resource: prm.resource, scope: "drive:read drive:write" });
  const br = new Browser(phone ? "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36" : undefined);
  let r = await br.go(`${as.authorization_endpoint}?${q}`);
  let html = await r.text();
  ok(r.status === 200 && html.includes(client.client_name), "authorize: sign-in page names the client");
  const p = field(html, "p");
  let link;
  if (TEST_KEY) link = await testLink(`${MCP_URL}/authorize/verify?p=${p}`);
  else {
    // A new address needs a Turnstile token when the drive Worker has the check on. Cloudflare's test secret
    // accepts its test token; against a real widget, use an address that already has an account.
    const ts = html.includes("cf-turnstile") ? { "cf-turnstile-response": process.env.TURNSTILE_TOKEN || "XXXX.DUMMY.TOKEN.XXXX" } : {};
    r = await br.post(`${MCP_URL}/authorize/email`, { p, email: EMAIL, ...ts });
    html = await r.text();
    ok(r.status === 200 && html.includes("Check your email"), "authorize: sign-in link requested", r.status + " " + (html.match(/class="warn"[^>]*>([^<]+)/) || [])[1]);
    link = await nextLink(VERIFY_RE);
  }
  if (checks) { // the link only works in the browser that started the flow
    const other = await fetch(link, { redirect: "manual" });
    ok((await other.text()).includes("different browser"), "authorize: the emailed link is refused in another browser (no cookie)");
  }
  r = await br.go(link);
  html = await r.text();
  ok(r.status === 200 && html.includes('name="token"'), "authorize: emailed link opens the sign-in page (GET does not use it up)");
  r = await br.post(`${MCP_URL}/authorize/verify`, { p: field(html, "p"), token: field(html, "token") });
  html = await r.text();
  ok(r.status === 200 && html.includes("Allow") && html.includes(EMAIL) && html.includes("127.0.0.1"), "authorize: signed in; consent page shows the account and the redirect host", r.status);
  if (checks) ok(html.includes("app on your computer"), "authorize: consent page warns about a loopback redirect");
  r = await br.post(`${MCP_URL}/authorize/consent`, { handle: field(html, "handle"), p: field(html, "p"), decision, where, folder, mode });
  let location = r.headers.get("location");
  if (phone) {
    const h = await r.text();
    ok(r.status === 200 && !location && h.includes("Approved") && h.includes("127.0.0.1"), "authorize: a phone gets an Approved page, not a redirect to the loopback address", r.status);
  }
  if (decision === "approve" && (checks || phone)) { // the CLI's agent picks up the callback the browser couldn't reach
    const lb = await fetch(`${MCP_URL}/authorize/loopback?state=${encodeURIComponent(state)}`);
    const j = await lb.json();
    ok(lb.status === 200 && j.callback && (phone || j.callback === location), "authorize: the loopback callback can be fetched by state", JSON.stringify(j));
    const again = await fetch(`${MCP_URL}/authorize/loopback?state=${encodeURIComponent(state)}`);
    ok(again.status === 404 && (await again.json()).status === "waiting", "authorize: the loopback callback is handed out only once");
    location = j.callback;
  }
  const loc = new URL(location || "http://x/");
  ok((r.status === 302 || phone) && loc.origin + loc.pathname === REDIRECT && loc.searchParams.get("state") === state && loc.searchParams.get("iss") === as.issuer,
    `authorize: redirected back to the client with state and iss (${decision})`, r.headers.get("location"));
  if (decision !== "approve") return { error: loc.searchParams.get("error") };
  const t = await fetch(as.token_endpoint, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: loc.searchParams.get("code"),
    redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource: prm.resource }) });
  const tok = await t.json();
  ok(t.status === 200 && tok.access_token && tok.refresh_token && tok.token_type?.toLowerCase() === "bearer", "token: code + PKCE verifier exchanged for access and refresh tokens", `scope=${tok.scope} expires_in=${tok.expires_in}`);
  tok.replay = { code: loc.searchParams.get("code"), verifier, client, at: Date.now() };
  return tok;
}

async function mcp(token, path = "/mcp") {
  const c = new Client({ name: "oauth-test", version: "1.0.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(MCP_URL + path), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  c.t = async (name, args) => { const r = await c.callTool({ name, arguments: args }); return { text: r.content.map((x) => x.text).join(""), isError: !!r.isError }; };
  return c;
}
const status = async (token) => (await fetch(`${MCP_URL}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status;
const refresh = (as, client, rt) => fetch(as.token_endpoint, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt, client_id: client.client_id }) });

try {
  if (tail) await sleep(8000); // let wrangler tail connect
  const { prm, as } = await discover();
  const run = "/oauth-" + Date.now();

  // ---- 1. full OAuth flow, whole drive, read-write
  const A = await register(as, "OAuth test client A");
  const ta = await authorize(as, prm, A, { checks: true });
  let ca = await mcp(ta.access_token);
  const tools = (await ca.listTools()).tools.map((t) => t.name);
  const want = ["list_files", "read_file", "write_file", "safe_write_file", "move", "delete", "make_folder", "search"];
  ok(want.every((t) => tools.includes(t)), "MCP with OAuth token: tools/list", tools.join(","));
  let r = await ca.t("write_file", { path: `${run}/shared/a.md`, content: "inside\n" });
  ok(!r.isError, "MCP with OAuth token: write_file", r.text);
  r = await ca.t("write_file", { path: `${run}/private.md`, content: "outside\n" });
  ok(!r.isError, "MCP with OAuth token: write_file outside the later folder", r.text);
  r = await ca.t("read_file", { path: `${run}/shared/a.md` });
  ok(!r.isError && r.text.endsWith("inside\n"), "MCP with OAuth token: read_file", r.text.split("\n")[0]);
  r = await ca.t("list_files", { path: run });
  ok(!r.isError && r.text.includes("private.md"), "MCP with OAuth token: list_files");
  await ca.close();

  // ---- 2. folder-scoped, read-only grant
  const B = await register(as, "OAuth test client B");
  const tb = await authorize(as, prm, B, { where: "folder", folder: `${run}/shared`, mode: "ro", phone: true });
  ok(tb.scope === "drive:read", "token: read-only grant carries scope drive:read only", tb.scope);
  const cb = await mcp(tb.access_token);
  r = await cb.t("read_file", { path: `${run}/shared/a.md` });
  ok(!r.isError && r.text.endsWith("inside\n"), "scoped read-only: read inside the folder works");
  r = await cb.t("write_file", { path: `${run}/shared/b.md`, content: "x" });
  ok(r.isError && /read-only|EROFS/.test(r.text), "scoped read-only: write inside the folder is refused", r.text);
  r = await cb.t("read_file", { path: `${run}/private.md` });
  ok(r.isError && /EACCES/.test(r.text), "scoped read-only: read outside the folder is refused", r.text);
  r = await cb.t("list_files", { path: run });
  ok(!r.isError && !r.text.includes("private.md") && r.text.includes("shared"), "scoped read-only: parent listing shows only the way to the folder", r.text.replace(/\n/g, " | "));
  r = await cb.t("search", { query: "outside" });
  ok(!r.isError && !r.text.includes("private.md"), "scoped read-only: search does not reach outside the folder", r.text.split("\n")[0]);
  r = await cb.t("delete", { path: `${run}/shared/a.md` });
  ok(r.isError, "scoped read-only: delete is refused", r.text);
  await cb.close();

  // ---- the person's own session, to look at and revoke keys
  const br = new Browser();
  if (!TEST_KEY) await br.go(`${DRIVE_URL}/api/auth/request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: EMAIL }) });
  const dl = new URL(TEST_KEY ? await testLink() : await nextLink(DIRECT_RE));
  const v = await (await fetch(`${DRIVE_URL}/api/auth/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: dl.searchParams.get("token") }) })).json();
  const S = { authorization: `Bearer ${v.session}`, "content-type": "application/json" };
  let keys = (await (await fetch(`${DRIVE_URL}/api/keys`, { headers: S })).json()).keys;
  const ka = keys.find((k) => k.name === "MCP: OAuth test client A" && k.active);
  const kb = keys.find((k) => k.name === "MCP: OAuth test client B" && k.active);
  ok(ka && ka.folder === "/" && !ka.readOnly, "keys: /api/keys lists \"MCP: OAuth test client A\" (whole drive, read-write)", JSON.stringify(ka));
  ok(kb && kb.folder === `${run}/shared` && kb.readOnly, "keys: /api/keys lists \"MCP: OAuth test client B\" (folder, read-only)", JSON.stringify(kb));
  ok(keys.filter((k) => k.kind === "session" && k.active).length === 1, "keys: the OAuth sign-in sessions were ended after consent", keys.filter((k) => k.kind === "session").map((k) => k.active).join(","));

  // ---- 3. refresh
  let rr = await refresh(as, A, ta.refresh_token);
  const ta2 = await rr.json();
  ok(rr.status === 200 && ta2.access_token && ta2.refresh_token && ta2.refresh_token !== ta.refresh_token, "refresh: new access token and rotated refresh token", rr.status + " " + JSON.stringify(ta2).slice(0, 200));
  ca = await mcp(ta2.access_token);
  r = await ca.t("read_file", { path: `${run}/private.md` });
  ok(!r.isError, "refresh: the new access token works");
  await ca.close();

  // ---- 4. revoke B's key: its token and its refresh stop working
  ok(await status(tb.access_token) === 200, "revoke: B's token works before");
  const rv = await fetch(`${DRIVE_URL}/api/keys/${kb.id}/revoke`, { method: "POST", headers: S });
  ok(rv.status === 200, "revoke: key turned off with /api/keys/<id>/revoke");
  const sb = await fetch(`${MCP_URL}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tb.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  ok(sb.status === 401 && /invalid_token/.test(sb.headers.get("www-authenticate") || ""), "revoke: B's access token now gets 401 invalid_token", sb.headers.get("www-authenticate"));
  rr = await refresh(as, B, tb.refresh_token);
  const rb = await rr.json();
  ok(rr.status === 400 && rb.error === "invalid_grant", "revoke: B's refresh token is refused (invalid_grant)", JSON.stringify(rb));
  ok(await status(ta2.access_token) === 200, "revoke: A is not affected");

  // ---- 5. raw agent key still works
  const ak = await (await fetch(`${DRIVE_URL}/api/keys`, { method: "POST", headers: S, body: JSON.stringify({ name: "raw test key" }) })).json();
  const cr = await mcp(ak.key);
  r = await cr.t("read_file", { path: `${run}/private.md` });
  ok(!r.isError && r.text.endsWith("outside\n"), "raw agent key as Bearer: read_file works");
  await cr.close();
  const cr2 = await mcp(ak.key, `/mcp/${ak.drive}`);
  r = await cr2.t("list_files", { path: run });
  ok(!r.isError, "raw agent key at /mcp/<drive>: list_files works");
  await cr2.close();
  await fetch(`${DRIVE_URL}/api/keys/${ak.id}/revoke`, { method: "POST", headers: S });
  ok(await status(ak.key) === 401, "raw agent key: 401 after it is turned off");
  ok(await status("rssd_00000000000000000000_" + "A".repeat(43)) === 401, "unknown agent key: 401");
  ok(await status("not-a-token") === 401, "garbage token: 401");

  // ---- 6. connecting client A again replaces its grant and turns off its old key
  const ta3 = await authorize(as, prm, A, { where: "folder", folder: `${run}/shared`, mode: "rw" });
  ok(await status(ta3.access_token) === 200, "re-connect: the new token works");
  keys = (await (await fetch(`${DRIVE_URL}/api/keys`, { headers: S })).json()).keys;
  ok(!keys.find((k) => k.id === ka.id).active, "re-connect: the old key of the same client is turned off");

  // ---- 7. deny
  const C = await register(as, "OAuth test client C");
  const d = await authorize(as, prm, C, { decision: "deny" });
  ok(d.error === "access_denied", "deny: client gets error=access_denied", d.error);
  keys = (await (await fetch(`${DRIVE_URL}/api/keys`, { headers: S })).json()).keys;
  ok(!keys.some((k) => k.name === "MCP: OAuth test client C"), "deny: no key was created");
  ok(keys.filter((k) => k.kind === "session" && k.active).length === 1, "deny: the sign-in session was ended");
  await fetch(`${DRIVE_URL}/api/auth/logout`, { method: "POST", headers: S });

  // ---- a code works once. KV caches reads for up to 60 s, so the library's replay check is only reliable
  // after that; PKCE still binds a code to the client's verifier.
  const rp = tb.replay;
  const wrong = await fetch(as.token_endpoint, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: ta3.replay.code,
    redirect_uri: REDIRECT, client_id: A.client_id, code_verifier: b64url(randomBytes(32)) }) });
  ok(wrong.status === 400, "token: a code with the wrong PKCE verifier is refused", wrong.status);
  const age = Date.now() - rp.at;
  if (age < 65000) await sleep(65000 - age);
  const t2 = await fetch(as.token_endpoint, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: rp.code,
    redirect_uri: REDIRECT, client_id: rp.client.client_id, code_verifier: rp.verifier }) });
  ok(t2.status === 400, "token: a used code is refused (checked 65 s later)", t2.status);
  ok(await status(ta2.access_token) === 401, "re-connect: the old token of the same client stops working (checked after KV's 60 s cache)");
  rr = await refresh(as, A, ta2.refresh_token);
  ok(rr.status === 400, "re-connect: the old refresh token of the same client is refused", rr.status);
  if (process.env.SAVE_TOKEN) (await import("node:fs")).writeFileSync(process.env.SAVE_TOKEN, ta3.access_token, { mode: 0o600 });
} catch (e) {
  console.log("FAIL exception", e && e.stack || e);
  failed++;
} finally {
  for (const t of tails) t.kill();
}
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
