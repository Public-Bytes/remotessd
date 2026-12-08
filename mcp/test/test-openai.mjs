// Offline checks for the ChatGPT plugin directory (no network, no deployment): the domain-verification path,
// explicit tool hints on every tool, and sign-in by ChatGPT's published OAuth client (CIMD) with its stable
// redirect URI. Runs the real server (src/index.js) in Node with an in-memory KV, a stub drive and a stub fetch
// for ChatGPT's client metadata document; cloudflare:workers is stubbed by test/workers-stub.mjs.
//   node --import ./test/workers-stub.mjs test/test-openai.mjs
import assert from "node:assert/strict";

const CHATGPT_CLIENT = "https://chatgpt.com/oauth/client.json";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
// The document as ChatGPT published it on 2026-12-07 (https://chatgpt.com/oauth/client.json).
const CIMD = {
  client_id: CHATGPT_CLIENT, client_uri: "https://chatgpt.com/", redirect_uris: [CHATGPT_REDIRECT],
  token_endpoint_auth_method: "private_key_jwt", token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"], response_types: ["code"],
  client_name: "ChatGPT", logo_uri: "https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
  token_endpoint_auth_signing_alg: "RS256", jwks_uri: "https://chatgpt.com/oauth/jwks.json",
};
globalThis.fetch = async (url) => {
  if (String(url) === CHATGPT_CLIENT) return new Response(JSON.stringify(CIMD), { headers: { "content-type": "application/json" } });
  throw new Error("unexpected network call in an offline test: " + url);
};

function memoryKV() {
  const m = new Map();
  return {
    async get(k, o) { const v = m.get(k); if (v == null) return null; return (o === "json" || o?.type === "json") ? JSON.parse(v) : v; },
    async put(k, v) { m.set(k, typeof v === "string" ? v : JSON.stringify(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix = "" } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
  };
}
// The drive Worker, as far as these checks need it: /api/me accepts the key, /api/config has no providers.
const DRIVE = { async fetch(req) {
  const p = new URL(req.url).pathname;
  if (p === "/api/me") return Response.json({ ok: true, drive: "d_test", key: { folder: "/", readOnly: false } });
  if (p === "/api/config") return Response.json({ signInWith: {} });
  return Response.json({ errno: "ENOENT" }, { status: 404 });
} };
const env = (extra = {}) => ({ OAUTH_KV: memoryKV(), DRIVE, DEFAULT_DRIVE: "-", PUBLIC_URL: "https://mcp.example.test", ...extra });
const ctx = { waitUntil() {}, passThroughOnException() {} };

const { default: worker } = await import("../src/index.js");
const call = (e, path, init) => worker.fetch(new Request("https://mcp.example.test" + path, init), e, ctx);
let n = 0;
const pass = (name) => { n++; console.log("PASS " + name); };

// ---- Domain verification
{
  const r = await call(env(), "/.well-known/openai-apps-challenge");
  assert.equal(r.status, 404);
  assert.match(await r.text(), /no OpenAI apps challenge token/);
  pass("challenge path answers 404 with a clear message when no token is set");
  const e = env({ OPENAI_APPS_CHALLENGE: "  tok_123-abc\n" });
  const ok = await call(e, "/.well-known/openai-apps-challenge");
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("content-type"), /^text\/plain/);
  assert.equal(await ok.text(), "tok_123-abc");
  pass("challenge path returns exactly the token as plain text");
  const head = await call(e, "/.well-known/openai-apps-challenge", { method: "HEAD" });
  assert.equal(head.status, 200);
  const post = await call(e, "/.well-known/openai-apps-challenge", { method: "POST" });
  assert.equal(post.status, 405);
  pass("challenge path allows GET and HEAD only");
}

// ---- Tool hints: every tool has a title and explicit boolean readOnlyHint, destructiveHint and openWorldHint.
{
  const key = "rssd_" + "0".repeat(20) + "_" + "A".repeat(43);
  const r = await call(env(), "/mcp", { method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
  assert.equal(r.status, 200, await r.clone().text());
  const tools = (await r.json()).result.tools;
  assert.equal(tools.length, 23, tools.map((t) => t.name).join(","));
  for (const t of tools) {
    assert.ok(t.title, `${t.name} has a title`);
    for (const h of ["readOnlyHint", "destructiveHint", "openWorldHint"]) assert.equal(typeof t.annotations?.[h], "boolean", `${t.name} sets ${h}`);
    if (t.annotations.readOnlyHint) assert.equal(t.annotations.destructiveHint, false, `${t.name}: read-only tools are not destructive`);
  }
  const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
  for (const w of ["write_file", "safe_write_file", "move", "delete", "extract_archive", "restore_version", "empty_deleted"]) assert.ok(hints[w].destructiveHint, `${w} is destructive`);
  for (const r of ["whoami", "list_files", "read_file", "search", "list_versions", "read_version", "list_deleted", "clone_status", "check_access_request"]) assert.ok(hints[r].readOnlyHint, `${r} is read-only`);
  assert.deepEqual(tools.filter((t) => t.annotations.openWorldHint).map((t) => t.name).sort(), ["add_team_members", "clone_repository"]);
  pass(`all ${tools.length} tools have a title and explicit readOnlyHint, destructiveHint and openWorldHint`);
}

// ---- Listing-safe tool responses: no internal drive IDs or upgrade language.
{
  const key = "rssd_" + "0".repeat(20) + "_" + "A".repeat(43);
  let membersStatus = 200;
  const e = env({ DRIVE: { async fetch(req) {
    if (new URL(req.url).pathname === "/api/members/request") {
      assert.equal(req.method, "POST");
      return membersStatus === 200 ? Response.json({
        confirm_url: "https://app.remotessd.com/members?confirm=sample", emails: ["ana@example.test"],
        invalid: [], already_members: [], seats_free: 0, expires_in: 86400,
      }) : Response.json({ errno: "EACCES", error: "team members need the Team plan; the owner can upgrade in Billing" }, { status: membersStatus });
    }
    return DRIVE.fetch(req);
  } } });
  const rpc = async (method, params) => {
    const res = await call(e, "/mcp", { method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  };
  const name = "add_team_members";
  const args = { name, arguments: { emails: ["ana@example.test"] } };
  const promo = /\b(plan|seats?|upgrade|billing)\b/i;
  const { tools } = await rpc("tools/list", {});
  assert.doesNotMatch(tools.find(t => t.name === name).description, promo);
  const { content } = await rpc("tools/call", { name: "whoami", arguments: {} });
  assert.deepEqual(JSON.parse(content[0].text), { folder: "/", read_only: false, expires: null });
  pass("whoami reports permissions, not the internal drive ID");
  const invited = await rpc("tools/call", args);
  assert.match(invited.content[0].text, /Nobody is added yet/);
  assert.match(invited.content[0].text, /does not have room/);
  assert.doesNotMatch(invited.content[0].text, promo);
  membersStatus = 403;
  const unavailable = await rpc("tools/call", args);
  assert.equal(unavailable.isError, true);
  assert.match(unavailable.content[0].text, /unavailable for this drive/);
  assert.doesNotMatch(unavailable.content[0].text, promo);
  pass("add_team_members describes capacity and availability without promoting upgrades");
}

// ---- ChatGPT sign-in: its CIMD client and stable redirect are accepted; the issuer metadata it relies on is there.
{
  const e = env();
  const as = await (await call(e, "/.well-known/oauth-authorization-server")).json();
  assert.equal(as.issuer, "https://mcp.example.test");
  assert.equal(as.authorization_response_iss_parameter_supported, true);
  assert.equal(as.client_id_metadata_document_supported, true);
  assert.ok(as.code_challenge_methods_supported.includes("S256"));
  assert.ok(["none", "private_key_jwt"].every((m) => as.token_endpoint_auth_methods_supported.includes(m)));
  const prm = await (await call(e, "/.well-known/oauth-protected-resource/mcp")).json();
  assert.deepEqual(prm.authorization_servers, [as.issuer]);
  pass("metadata qualifies for ChatGPT's stable redirect (iss supported, issuer matches, CIMD, S256)");

  const q = (redirect) => new URLSearchParams({ response_type: "code", client_id: CHATGPT_CLIENT, redirect_uri: redirect,
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", state: "s1", scope: "drive:read drive:write",
    resource: prm.resource });
  const good = await call(e, "/authorize?" + q(CHATGPT_REDIRECT));
  const html = await good.text();
  assert.equal(good.status, 200, html.slice(0, 300));
  assert.match(html, /Connect ChatGPT to your drive/);
  pass("ChatGPT's client (CIMD) with redirect " + CHATGPT_REDIRECT + " reaches the sign-in page");
  const bad = await call(e, "/authorize?" + q("https://chatgpt.com/connector/oauth/not-in-the-document"));
  const badBody = await bad.text();
  assert.notEqual(bad.status, 200);
  assert.match(badBody, /redirect/i, badBody.slice(0, 300));
  assert.ok(!(bad.headers.get("location") || "").startsWith("https://chatgpt.com/"), "never redirects to an unlisted URI");
  pass("a redirect URI that ChatGPT's document does not list is refused");
}

console.log(`ALL PASSED (${n} checks)`);
