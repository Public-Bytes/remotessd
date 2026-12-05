// Sign in with Google and GitHub (src/oauth.js), offline: the provider endpoints are replaced by a stub fetch.
import assert from "node:assert/strict";
import { oauthSignIn, signInLinks } from "../src/oauth.js";
// Same check as safeEq in src/account-drive.js (that module imports cloudflare:workers, which Node can't load).
const safeEq = async (given, secret) => !!secret && typeof given === "string" && !!given && given === secret;

const env = { PUBLIC_URL: "https://app.example", LINK_BASE: "https://app.example/signin", SIGNIN_ORIGINS: "https://mcp.example",
  GOOGLE_CLIENT_ID: "gid", GOOGLE_CLIENT_SECRET: "gsecret", GITHUB_CLIENT_ID: "hid", GITHUB_CLIENT_SECRET: "hsecret" };
const minted = [];
const codes = [];
const deps = { safeEq, mintLink: async (email) => { minted.push(email); return "TOKEN" + minted.length; },
  mintCode: async (email, challenge) => { codes.push({ email, challenge }); return "123456"; } };
const call = (url, cookie, e = env) => {
  const u = new URL(url);
  const req = new Request(url, { headers: cookie ? { cookie } : {} });
  return oauthSignIn(req, e, u, u.pathname, deps);
};
let provider = {};
const sent = [];
globalThis.fetch = async (url, init = {}) => {
  sent.push({ url: String(url), init });
  const r = provider[new URL(url).host + new URL(url).pathname];
  if (!r) throw new Error("unexpected fetch " + url);
  return new Response(JSON.stringify(r.body), { status: r.status || 200, headers: { "content-type": "application/json" } });
};
async function start(name, next) {
  const r = await call(`https://app.example/api/auth/${name}/start${next ? "?next=" + encodeURIComponent(next) : ""}`);
  assert.equal(r.status, 302);
  const to = new URL(r.headers.get("location"));
  const cookie = r.headers.get("set-cookie").split(";")[0];
  return { to, cookie, state: to.searchParams.get("state") };
}

// Links only for configured providers.
assert.deepEqual(signInLinks(env, "x"), { google: "https://app.example/api/auth/google/start", github: "https://app.example/api/auth/github/start" });
assert.deepEqual(signInLinks({ GOOGLE_CLIENT_ID: "a" }, "https://o"), { google: null, github: null });
assert.equal((await call("https://app.example/api/auth/github/start", null, { ...env, GITHUB_CLIENT_SECRET: "" })).status, 404);
console.log("PASS only providers with an id and a secret are offered");

// Start: PKCE S256, state, exact redirect URI, HttpOnly __Host- cookie.
{
  const { to, cookie } = await start("google");
  assert.equal(to.origin + to.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(to.searchParams.get("redirect_uri"), "https://app.example/api/auth/google/callback");
  assert.equal(to.searchParams.get("code_challenge_method"), "S256");
  assert.equal(to.searchParams.get("scope"), "openid email");
  assert.match(cookie, /^__Host-rssd-oauth=google\./);
  const r = await call("https://app.example/api/auth/google/start?next=" + encodeURIComponent("https://evil.example/x"));
  assert.equal(r.status, 400);
}
console.log("PASS start sends PKCE, state and the registered redirect URI, and refuses a foreign next");

// Google happy path: verified email -> one-time link on the web sign-in page.
{
  const { cookie, state } = await start("google");
  provider = { "oauth2.googleapis.com/token": { body: { access_token: "AT" } },
    "openidconnect.googleapis.com/v1/userinfo": { body: { email: "Person@Gmail.com", email_verified: true } } };
  sent.length = 0;
  const r = await call(`https://app.example/api/auth/google/callback?code=C&state=${state}`, cookie);
  assert.equal(r.headers.get("location"), "https://app.example/signin?token=TOKEN1");
  assert.equal(minted.at(-1), "person@gmail.com");
  const body = new URLSearchParams(sent[0].init.body);
  assert.equal(body.get("client_secret"), "gsecret");
  assert.ok(body.get("code_verifier").length >= 43);
  assert.match(r.headers.get("set-cookie"), /Max-Age=0/);
}
console.log("PASS a verified Google address gets a one-time sign-in link");

// Google unverified email, wrong state, other provider's cookie: no link.
{
  const before = minted.length;
  let { cookie, state } = await start("google");
  provider["openidconnect.googleapis.com/v1/userinfo"] = { body: { email: "a@b.co", email_verified: false } };
  let r = await call(`https://app.example/api/auth/google/callback?code=C&state=${state}`, cookie);
  assert.match(new URL(r.headers.get("location")).searchParams.get("error"), /hasn't verified/);
  r = await call(`https://app.example/api/auth/google/callback?code=C&state=WRONG`, cookie);
  assert.match(new URL(r.headers.get("location")).searchParams.get("error"), /expired/);
  r = await call(`https://app.example/api/auth/google/callback?code=C&state=${state}`, null);
  assert.match(new URL(r.headers.get("location")).searchParams.get("error"), /expired/);
  ({ cookie, state } = await start("github"));
  r = await call(`https://app.example/api/auth/google/callback?code=C&state=${state}`, cookie);
  assert.match(new URL(r.headers.get("location")).searchParams.get("error"), /expired/);
  assert.equal(minted.length, before);
}
console.log("PASS unverified addresses, a wrong state, no cookie or another provider's cookie get no link");

// GitHub: only the primary verified address; back to the MCP page when next was given.
{
  const next = "https://mcp.example/authorize/verify?p=abc";
  const { to, cookie, state } = await start("github", next);
  assert.equal(to.origin + to.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(to.searchParams.get("scope"), "user:email");
  provider = { "github.com/login/oauth/access_token": { body: { access_token: "GT" } },
    "api.github.com/user/emails": { body: [{ email: "x@unverified.co", primary: false, verified: false },
      { email: "Dev@Example.com", primary: true, verified: true }, { email: "old@example.com", primary: false, verified: true }] } };
  sent.length = 0;
  const r = await call(`https://app.example/api/auth/github/callback?code=C&state=${state}`, cookie);
  const loc = new URL(r.headers.get("location"));
  assert.equal(loc.origin + loc.pathname, "https://mcp.example/authorize/verify");
  assert.equal(loc.searchParams.get("p"), "abc");
  assert.ok(loc.searchParams.get("token"));
  assert.equal(minted.at(-1), "dev@example.com");
  assert.equal(sent[0].init.headers.accept, "application/json");
  assert.equal(sent[1].init.headers["user-agent"], "remotessd");
}
console.log("PASS GitHub uses the primary verified address and returns to the MCP page");

// GitHub: token error (GitHub answers 200 with an error), and no verified primary address.
{
  const before = minted.length;
  let { cookie, state } = await start("github");
  provider["github.com/login/oauth/access_token"] = { body: { error: "bad_verification_code" } };
  let r = await call(`https://app.example/api/auth/github/callback?code=C&state=${state}`, cookie);
  assert.match(new URL(r.headers.get("location")).searchParams.get("error"), /failed/);
  ({ cookie, state } = await start("github"));
  provider["github.com/login/oauth/access_token"] = { body: { access_token: "GT" } };
  provider["api.github.com/user/emails"] = { body: [{ email: "a@b.co", primary: true, verified: false }] };
  r = await call(`https://app.example/api/auth/github/callback?code=C&state=${state}`, cookie);
  assert.match(new URL(r.headers.get("location")).searchParams.get("error"), /no verified primary/);
  ({ cookie, state } = await start("github"));
  r = await call(`https://app.example/api/auth/github/callback?error=access_denied&state=${state}`, cookie);
  assert.match(new URL(r.headers.get("location")).searchParams.get("error"), /cancelled/);
  assert.equal(minted.length, before);
}
console.log("PASS GitHub token errors, unverified addresses and a cancel get no link");

// Desktop app: ?app=<challenge> ends on a page with a six-digit code for that challenge, not a redirect.
{
  const ch = "A".repeat(43);
  const r0 = await call(`https://app.example/api/auth/google/start?app=${ch}`);
  assert.equal(r0.status, 302);
  const cookie = r0.headers.get("set-cookie").split(";")[0], state = new URL(r0.headers.get("location")).searchParams.get("state");
  provider = { "oauth2.googleapis.com/token": { body: { access_token: "AT" } },
    "openidconnect.googleapis.com/v1/userinfo": { body: { email: "App@Example.com", email_verified: true } } };
  const before = minted.length;
  const r = await call(`https://app.example/api/auth/google/callback?code=C&state=${state}`, cookie);
  assert.equal(r.status, 200);
  const page = await r.text();
  assert.match(page, /123456/);
  assert.match(page, /<link rel="icon" href="\/icon\.svg"/);
  assert.deepEqual(codes.at(-1), { email: "app@example.com", challenge: ch });
  assert.equal(minted.length, before);
  assert.match(r.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await call("https://app.example/api/auth/google/start?app=short")).status, 400);
  assert.equal((await call(`https://app.example/api/auth/github/start?app=${ch}&next=${encodeURIComponent("https://mcp.example/a")}`)).status, 400);
}
console.log("PASS the desktop app's challenge gets a six-digit code page, and a bad challenge is refused");

// A refused account limit (oauthGuard) ends the sign-in on the sign-in page with its message, and no link.
{
  const { cookie, state } = await start("google");
  provider = { "oauth2.googleapis.com/token": { body: { access_token: "AT" } },
    "openidconnect.googleapis.com/v1/userinfo": { body: { email: "x@example.com", email_verified: true } } };
  const u = new URL(`https://app.example/api/auth/google/callback?code=C&state=${state}`);
  const r = await oauthSignIn(new Request(u, { headers: { cookie } }), env, u, u.pathname, { safeEq,
    mintLink: async () => ({ status: 429, errno: "ERATE", error: "too many new accounts from this network; try again in about an hour" }), mintCode: deps.mintCode });
  const loc = new URL(r.headers.get("location"));
  assert.equal(loc.pathname, "/signin"); assert.match(loc.searchParams.get("error"), /too many new accounts/); assert.equal(loc.searchParams.get("token"), null);
}
console.log("PASS a refused account limit ends the sign-in with its message");
