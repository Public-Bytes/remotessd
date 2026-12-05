// Sign in with Google or GitHub (OAuth 2.0 authorization code flow with PKCE).
//
//   GET /api/auth/<provider>/start[?next=<url>]  sends the browser to the provider. `next` is a sign-in page
//       of another remoteSSD service (the MCP server's /authorize/verify); only origins in SIGNIN_ORIGINS are
//       allowed. The state, the PKCE verifier and `next` are kept in a short-lived HttpOnly cookie, so the
//       flow must finish in the browser that started it.
//   GET /api/auth/<provider>/callback             the provider sends the browser back here with a code. The
//       Worker trades the code for an access token and reads an email address the provider has verified:
//       Google's userinfo email when email_verified is true, or the primary verified address from GitHub's
//       /user/emails. It then creates the same one-time sign-in link an email would carry and redirects to
//       it: /signin?token=... in the web app, or `next` with ?token=... for the MCP server. The existing link
//       verification then signs the person in, so accounts are matched by email and MAX_ACCOUNTS and
//       sessions behave exactly as for email sign-in. No email is sent.
//   ?app=<challenge> on start, for the desktop app: its window can't finish the provider's sign-in (Google
//       refuses embedded browsers, and the app opens other sites in the system browser). The app opens start
//       in the system browser with a random 43-character challenge, and the callback shows a six-digit code
//       there instead of redirecting. The person types the code into the app, which redeems it with the same
//       challenge + code check as an emailed code (POST /api/auth/verify, five attempts). The code reaches the
//       app only through the person, so a link someone else sends can't sign them in elsewhere.
//
// Configuration per provider: GOOGLE_CLIENT_ID (var) and GOOGLE_CLIENT_SECRET (secret); GITHUB_CLIENT_ID (var)
// and GITHUB_CLIENT_SECRET (secret). The redirect URI registered with the provider is
// PUBLIC_URL + /api/auth/<provider>/callback. A provider without both values answers 404.

const PROVIDERS = {
  google: {
    id: "GOOGLE_CLIENT_ID", secret: "GOOGLE_CLIENT_SECRET",
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    authParams: { scope: "openid email", prompt: "select_account" },
    async email(token) {
      const r = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: `Bearer ${token}` } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.email) return { error: "Google didn't share an email address. Try again." };
      if (j.email_verified !== true) return { error: "Google hasn't verified this email address. Sign in with an email code instead." };
      return { email: j.email };
    },
  },
  github: {
    id: "GITHUB_CLIENT_ID", secret: "GITHUB_CLIENT_SECRET",
    authUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    authParams: { scope: "user:email", allow_signup: "true" },
    async email(token) {
      // GitHub lets people list addresses they haven't confirmed, so only the primary verified one counts.
      const r = await fetch("https://api.github.com/user/emails", { headers: { authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json", "user-agent": "remotessd", "x-github-api-version": "2022-11-28" } });
      const list = await r.json().catch(() => null);
      if (!r.ok || !Array.isArray(list)) return { error: "GitHub didn't share an email address. Try again." };
      const e = list.find((x) => x && x.primary && x.verified && x.email);
      if (!e) return { error: "Your GitHub account has no verified primary email. Verify it on GitHub, or sign in with an email code." };
      return { email: e.email };
    },
  },
};
const NAME = { google: "Google", github: "GitHub" };
const ROUTE = /^\/api\/auth\/(google|github)\/(start|callback)$/;
const COOKIE = "__Host-rssd-oauth";
const APP_RE = /^[A-Za-z0-9_-]{43}$/;
const FLOW_TTL = 600; // seconds the browser has to finish at the provider

const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const b64url = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = (s) => b64url(new TextEncoder().encode(s));
const dec = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));

export const providerEnabled = (env, name) => !!(PROVIDERS[name] && env[PROVIDERS[name].id] && env[PROVIDERS[name].secret]);
// Start URLs of the configured providers, for /api/config: { google: url|null, github: url|null }.
export const signInLinks = (env, origin) => Object.fromEntries(Object.keys(PROVIDERS).map((n) =>
  [n, providerEnabled(env, n) ? `${env.PUBLIC_URL || origin}/api/auth/${n}/start` : null]));

function allowedNext(env, raw) {
  if (!raw) return null;
  let next;
  try { next = new URL(String(raw)); } catch { return undefined; }
  const allowed = String(env.SIGNIN_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return allowed.includes(next.origin) ? next : undefined;
}

function readCookie(req) {
  const m = (req.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_.-]+)`));
  if (!m) return null;
  const [provider, state, verifier, next, appChallenge] = m[1].split(".");
  if (!provider || !state || !verifier) return null;
  let n = null;
  if (next) { try { n = dec(next); } catch { return null; } }
  return { provider, state, verifier, next: n, app: APP_RE.test(appChallenge || "") ? appChallenge : null };
}

const clearCookie = `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

// Where a failed sign-in lands: the web app's sign-in page (or the MCP page) with a readable message.
function failTo(env, u, next, msg) {
  const to = next ? new URL(next) : new URL(`${env.LINK_BASE || (env.PUBLIC_URL || u.origin) + "/signin"}`);
  to.searchParams.set("error", msg);
  return new Response(null, { status: 302, headers: { location: to.toString(), "set-cookie": clearCookie, "cache-control": "no-store" } });
}

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function codePage(name, code) {
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>remoteSSD sign-in code</title><link rel="icon" href="/icon.svg" type="image/svg+xml">
<body style="font:16px/1.5 system-ui,sans-serif;max-width:30em;margin:3em auto;padding:0 16px;text-align:center"><h1>remoteSSD</h1>
<p>You signed in with ${esc(name)}. Enter this code in the remoteSSD app:</p>
<p style="font:600 40px/1.2 ui-monospace,monospace;letter-spacing:.15em;margin:.6em 0" data-testid="app-code">${esc(code)}</p>
<p style="color:#666;font-size:.9em">It works once and expires in 15 minutes. You can close this tab afterwards.</p>`,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
      "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'", "set-cookie": clearCookie } });
}

// `mintLink(email)` stores a one-time sign-in link for a verified address and returns its token;
// `mintCode(email, challenge)` stores a six-digit code for the desktop app's challenge and returns the code.
// Either may return a refusal object ({ error, ... }) instead, which ends the sign-in with that message.
export async function oauthSignIn(req, env, u, path, { mintLink, mintCode, safeEq }) {
  const m = path.match(ROUTE);
  if (!m || req.method !== "GET") return null;
  const [, name, step] = m;
  const p = PROVIDERS[name];
  if (!providerEnabled(env, name)) return Response.json({ errno: "ENOENT", error: `${NAME[name]} sign-in is not set up here` }, { status: 404 });
  const redirectUri = `${env.PUBLIC_URL || u.origin}/api/auth/${name}/callback`;

  if (step === "start") {
    const next = allowedNext(env, u.searchParams.get("next"));
    if (next === undefined) return Response.json({ errno: "EINVAL", error: "next is not an allowed sign-in page" }, { status: 400 });
    const appChallenge = u.searchParams.get("app");
    if (appChallenge && (next || !APP_RE.test(appChallenge))) return Response.json({ errno: "EINVAL", error: "app must be a 43-character challenge" }, { status: 400 });
    const state = b64url(rand(24)), verifier = b64url(rand(32));
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const to = new URL(p.authUrl);
    for (const [k, v] of Object.entries({ client_id: env[p.id], redirect_uri: redirectUri, response_type: "code", state,
      code_challenge: challenge, code_challenge_method: "S256", ...p.authParams })) to.searchParams.set(k, v);
    const value = [name, state, verifier, next ? enc(next.toString()) : "", appChallenge || ""].join(".");
    return new Response(null, { status: 302, headers: { location: to.toString(), "cache-control": "no-store",
      "set-cookie": `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${FLOW_TTL}` } });
  }

  // Callback: the cookie must come from a start for this provider in this browser, with the same state.
  const c = readCookie(req);
  const next = c && c.next ? allowedNext(env, c.next) || null : null;
  if (!c || c.provider !== name || !(await safeEq(u.searchParams.get("state") || "", c.state)))
    return failTo(env, u, null, `This ${NAME[name]} sign-in expired or was started in another browser. Try again.`);
  if (u.searchParams.get("error")) return failTo(env, u, next, `${NAME[name]} sign-in was cancelled.`);
  const code = u.searchParams.get("code");
  if (!code) return failTo(env, u, next, `${NAME[name]} didn't send a sign-in code. Try again.`);

  let email;
  try {
    const t = await fetch(p.tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ code, client_id: env[p.id], client_secret: env[p.secret], redirect_uri: redirectUri,
        grant_type: "authorization_code", code_verifier: c.verifier }) });
    const tj = await t.json().catch(() => ({}));
    if (!t.ok || !tj.access_token) return failTo(env, u, next, `${NAME[name]} sign-in failed. Try again.`);
    const r = await p.email(tj.access_token);
    if (r.error) return failTo(env, u, next, r.error);
    email = String(r.email).trim().toLowerCase();
  } catch {
    return failTo(env, u, next, `Couldn't reach ${NAME[name]}. Try again in a moment.`);
  }

  // Either mint returns a refusal ({ error }) when the network has made too many new accounts (oauthGuard).
  const minted = c.app ? await mintCode(email, c.app) : await mintLink(email);
  if (minted && typeof minted === "object") return failTo(env, u, next, String(minted.error || "Sign-in isn't available right now. Try again later."));
  if (c.app) return codePage(NAME[name], minted);
  const token = minted;
  const to = next ? new URL(next) : new URL(`${env.LINK_BASE || (env.PUBLIC_URL || u.origin) + "/signin"}`);
  to.searchParams.set("token", token);
  return new Response(null, { status: 302, headers: { location: to.toString(), "set-cookie": clearCookie,
    "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}
