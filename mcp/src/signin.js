// OAuth sign-in and consent pages of the MCP server (the authorization endpoint the OAuth library leaves
// to the app). The flow:
//   GET  /authorize           the library checks the client's request; we keep it in KV for 30 minutes,
//                             bind it to this browser with a cookie, and ask for an email address
//   POST /authorize/email     the drive Worker emails a one-time sign-in link that opens /authorize/verify
//   POST /authorize/oauth     or: Google or GitHub sign-in on the drive Worker, which returns to /authorize/verify
//   GET  /authorize/verify    the link's page; it posts the token (a GET never uses up the link)
//   POST /authorize/verify    signs in (a 15-minute session) and shows the consent page: whole drive or one
//                             folder, read-only or read-write
//   POST /authorize/consent   creates an agent key "MCP: <client>" with that scope, ends the session, and
//                             sends the browser back to the client with an authorization code. The key is
//                             kept (encrypted) in the grant's props; access tokens carry it to the drive.
import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { ICON_URL } from "./icon.js";

const PENDING_TTL = 30 * 60; // seconds
const SESSION_TTL = 15 * 60;
const COOKIE = "__Host-rssd-signin";
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rid = () => [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, "0")).join("");
const SAFE_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
  "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" };

function page(title, body, { status = 200, headers } = {}) {
  const h = new Headers(headers);
  for (const [k, v] of Object.entries(SAFE_HEADERS)) if (!h.has(k)) h.set(k, v);
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title><link rel="icon" href="${ICON_URL}" type="image/svg+xml">
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34em;margin:3em auto;padding:0 16px;color:#222;background:#fff}
input[type=email],input[type=text]{font:inherit;padding:.4em;width:100%;box-sizing:border-box}button{font:inherit;padding:.45em 1.1em;margin:.6em .4em 0 0}
button.provider{display:inline-flex;align-items:center;gap:8px}fieldset{border:1px solid #ccc;border-radius:6px;margin:1em 0}.warn{background:#fff4d6;padding:.6em;border-radius:6px}.muted{color:#666;font-size:.9em}
@media (prefers-color-scheme:dark){body{background:#161616;color:#eee}.warn{background:#4a3c10}.muted{color:#aaa}fieldset{border-color:#555}}</style>
<h1>remoteSSD</h1>${body}`, { status, headers: h });
}
const errorPage = (msg, status = 400) => page("remoteSSD sign-in", `<p>${esc(msg)}</p>`, { status });

const cookieOf = (req) => ((req.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{36})`)) || [])[1] || null;
const pkey = (id) => `rssd-signin:${id}`;
async function loadPending(req, env, id) {
  if (!id || cookieOf(req) !== id) return null; // the flow must finish in the browser that started it
  return env.OAUTH_KV.get(pkey(id), "json");
}
const savePending = (env, id, p) => env.OAUTH_KV.put(pkey(id), JSON.stringify(p), { expirationTtl: PENDING_TTL });

// Calls the drive Worker (accounts API) through the service binding. `ip`: the browser's IP, passed in
// x-rssd-client-ip so the drive Worker's per-network email limits apply here too. The drive Worker believes
// that header only through its McpBinding entrypoint, which only a service binding can reach.
export function driveApi(env) {
  const base = env.DRIVE_URL || "https://drive";
  return async (method, path, { key, body, ip } = {}) => {
    const headers = { "content-type": "application/json" };
    if (key) headers.authorization = `Bearer ${key}`;
    if (ip) headers["x-rssd-client-ip"] = ip;
    const req = new Request(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const r = await (env.DRIVE ? env.DRIVE.fetch(req) : fetch(req));
    let j = {};
    try { j = await r.json(); } catch {}
    return { status: r.status, ok: r.ok, ...j };
  };
}

// Turnstile (TURNSTILE_SITEKEY): new addresses must pass it (the drive Worker checks the token); people who
// already have an account can sign in even if it doesn't load. It only shows itself when it needs a click.
// On submit, the form waits up to 5 seconds for a token that isn't there yet, then sends anyway.
const turnstile = (env) => env.TURNSTILE_SITEKEY ? {
  head: `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`,
  widget: `<div class="cf-turnstile" data-sitekey="${esc(env.TURNSTILE_SITEKEY)}" data-theme="auto" data-size="flexible" data-appearance="interaction-only" data-action="signin"></div>`,
  script: `<script>(()=>{const f=document.getElementById("signin");let sent=false;f.addEventListener("submit",(e)=>{if(sent)return;
const t=()=>f.querySelector("[name=cf-turnstile-response]");if(!window.turnstile||!t()||t().value)return;e.preventDefault();sent=true;
f.querySelector("button").disabled=true;const end=Date.now()+5000;(function w(){if(t().value||Date.now()>end)f.submit();else setTimeout(w,150)})()});})()</script>`,
} : { head: "", widget: "", script: "" };

// Provider marks for the sign-in buttons, as the providers' sign-in branding asks (Google's four-color G).
const MARKS = {
  google: '<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>',
  github: '<svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>',
};
// Start URLs of the drive Worker's Google and GitHub sign-in ({ google, github }, null when not set up).
async function providerLinks(env) {
  try { const c = await driveApi(env)("GET", "/api/config"); return c.signInWith || {}; } catch { return {}; }
}

function signinForm(env, p, details, id, note = "", links = {}) {
  const ts = turnstile(env);
  const buttons = [["google", "Google"], ["github", "GitHub"]].filter(([k]) => links[k])
    .map(([k, n]) => `<button class="provider" name="provider" value="${k}">${MARKS[k]}Continue with ${n}</button>`).join("");
  const other = buttons ? `<form method="post" action="/authorize/oauth"><input type="hidden" name="p" value="${id}">${buttons}</form>` : "";
  return page("Connect to remoteSSD", `${ts.head}<p><strong>${esc(details.clientName)}</strong> wants to connect to your remoteSSD drive.</p>
${note}<form method="post" action="/authorize/email" id="signin"><input type="hidden" name="p" value="${id}">
<p><label>Your email<br><input type="email" name="email" required autocomplete="email" value="${esc(p.email || "")}"></label></p>
${ts.widget}<button>Email me a sign-in code</button></form>${ts.script}
${other}
<p class="muted">You'll choose what it may access after you sign in. New to remoteSSD? Signing in creates your account and drive.</p>`);
}

function consentPage(details, handle, id, p, folders) {
  const origin = details.clientDomain
    ? `Published by <strong>${esc(details.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  const list = folders.map((f) => `<option value="${esc(f)}">`).join("");
  return page("Allow access?", `<p>Signed in as <strong>${esc(p.email)}</strong>.</p>
<h2>Allow ${esc(details.clientName)} to use your drive?</h2>
<p>${origin} Access will be sent to <strong>${esc(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? `<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>` : ""}
<form method="post" action="/authorize/consent"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="p" value="${id}">
<fieldset><legend>Which files</legend>
<label><input type="radio" name="where" value="all" checked> The whole drive</label><br>
<label><input type="radio" name="where" value="folder"> Only this folder:</label>
<input type="text" name="folder" list="folders" placeholder="/projects/site" autocomplete="off"><datalist id="folders">${list}</datalist></fieldset>
<fieldset><legend>What it may do</legend>
<label><input type="radio" name="mode" value="rw" checked> Read and change files</label><br>
<label><input type="radio" name="mode" value="ro"> Only read files</label></fieldset>
<p class="muted">This creates an agent key named "MCP: ${esc(details.clientName.slice(0, 80))}". Turn it off any time in your keys, and the app loses access at once.</p>
<button name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button></form>`, {});
}

async function showConsent(env, oauth, p, id) {
  const details = await oauth.describeConsent(p.req);
  const consent = await oauth.beginConsent(p.req);
  let folders = [];
  try { // top-level folders as suggestions; one billed drive operation
    const r = await driveApi(env)("GET", "/d/-/list?path=%2F", { key: p.session });
    if (r.ok) folders = (r.entries || []).filter((e) => e.kind === "d").map((e) => e.path).sort().slice(0, 200);
  } catch {}
  const res = consentPage(details, consent.handle, id, p, folders);
  for (const [k, v] of consent.headers) res.headers.append(k, v);
  return res;
}

export async function signin(req, env) {
  const u = new URL(req.url);
  const oauth = env.OAUTH_PROVIDER;
  const api = driveApi(env);
  try {
    if (u.pathname === "/authorize" && req.method === "GET") {
      const authReq = await oauth.parseAuthRequest(req);
      const details = await oauth.describeConsent(authReq);
      const id = rid();
      await savePending(env, id, { req: authReq, created: Date.now() });
      const res = signinForm(env, {}, details, id, "", await providerLinks(env));
      res.headers.append("set-cookie", `${COOKIE}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${PENDING_TTL}`);
      return res;
    }
    const form = req.method === "POST" ? await req.formData() : null;
    const id = form ? String(form.get("p") || "") : u.searchParams.get("p");
    const gone = "This sign-in has expired or was opened in a different browser. Start connecting again from the app.";

    if (u.pathname === "/authorize/email" && req.method === "POST") {
      const p = await loadPending(req, env, id);
      if (!p) return errorPage(gone);
      const email = String(form.get("email") || "").trim();
      const captcha = String(form.get("cf-turnstile-response") || "") || undefined;
      const r = await api("POST", "/api/auth/request", { ip: req.headers.get("cf-connecting-ip") || undefined,
        body: { email, captcha, method: "code", next: `${env.PUBLIC_URL || u.origin}/authorize/verify?p=${id}` } });
      if (!r.ok) {
        const msg = r.error ? r.error.charAt(0).toUpperCase() + r.error.slice(1) : "Could not send the code. Try again in a moment.";
        return signinForm(env, { email }, await oauth.describeConsent(p.req), id, `<p class="warn" role="alert">${esc(msg)}</p>`, await providerLinks(env));
      }
      p.challenge = r.challenge;
      p.email = email.toLowerCase();
      await savePending(env, id, p);
      return page("Check your email", `<p>Enter the six-digit code we sent to <strong>${esc(email)}</strong>. It expires in 15 minutes.</p>
<form method="post" action="/authorize/verify"><input type="hidden" name="p" value="${esc(id)}">
<label>Sign-in code <input name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" autofocus required></label>
<button>Continue</button></form>`);
    }

    // Google or GitHub: the drive Worker's sign-in sends the browser back to /authorize/verify with a
    // one-time token (or with ?error= when it didn't sign in), like an emailed link.
    if (u.pathname === "/authorize/oauth" && req.method === "POST") {
      const p = await loadPending(req, env, id);
      if (!p) return errorPage(gone);
      const start = (await providerLinks(env))[String(form.get("provider") || "")];
      if (!start) return errorPage("That sign-in option isn't available. Go back and use an email code.");
      delete p.challenge; // the token from the provider replaces any email code that was asked for
      await savePending(env, id, p);
      const to = new URL(start);
      to.searchParams.set("next", `${env.PUBLIC_URL || u.origin}/authorize/verify?p=${id}`);
      return new Response(null, { status: 302, headers: { location: to.toString(), "cache-control": "no-store" } });
    }

    if (u.pathname === "/authorize/verify" && req.method === "GET") {
      const token = u.searchParams.get("token") || "";
      if (!cookieOf(req) || cookieOf(req) !== id) return errorPage(gone);
      if (u.searchParams.get("error")) {
        const p = await loadPending(req, env, id);
        if (!p) return errorPage(gone);
        return signinForm(env, p, await oauth.describeConsent(p.req), id,
          `<p class="warn" role="alert">${esc(u.searchParams.get("error"))}</p>`, await providerLinks(env));
      }
      // Posting needs a click or script, so a mail scanner that opens the link doesn't use it up.
      return page("Signing in", `<form method="post" action="/authorize/verify"><input type="hidden" name="p" value="${esc(id)}">
<input type="hidden" name="token" value="${esc(token)}"><p>Signing in…</p><noscript><button>Continue</button></noscript></form>
<script>document.forms[0].submit()</script>`);
    }

    if (u.pathname === "/authorize/verify" && req.method === "POST") {
      const p = await loadPending(req, env, id);
      if (!p) return errorPage(gone);
      if (!p.session) {
        const cf = req.cf || {};
        const r = await api("POST", "/api/auth/verify", { body: { ...(p.challenge ? { challenge: p.challenge, code: String(form.get("code") || "") } : { token: String(form.get("token") || "") }), ttl: SESSION_TTL,
          where: { continent: cf.continent, longitude: cf.longitude, country: cf.country } } });
        if (!r.ok || !r.session) return errorPage(r.error || "Sign-in failed.", r.status >= 500 ? r.status : 401);
        Object.assign(p, { session: r.session, drive: r.drive, email: r.account && r.account.email });
        await savePending(env, id, p);
      }
      return showConsent(env, oauth, p, id);
    }

    if (u.pathname === "/authorize/consent" && req.method === "POST") {
      const p = await loadPending(req, env, id);
      if (!p || !p.session) return errorPage(gone);
      const handle = String(form.get("handle") || "");
      const done = async () => { await env.OAUTH_KV.delete(pkey(id)); await api("POST", "/api/auth/logout", { key: p.session }); };
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(req, handle);
        await done();
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const ro = form.get("mode") === "ro";
      const folder = form.get("where") === "folder" ? String(form.get("folder") || "").trim() : "/";
      if (!folder.startsWith("/")) return errorPage("Folder paths start with /, for example /projects/site. Go back and fix the folder.");
      const scope = ro ? ["drive:read"] : ["drive:read", "drive:write"];
      const approved = await oauth.approveConsent(req, handle, { scope });
      const details = await oauth.describeConsent(approved.request);
      const name = `MCP: ${details.clientName}`.replace(/[\u0000-\u001f]/g, " ").slice(0, 100);
      const k = await api("POST", "/api/keys", { key: p.session, body: { name, folder, readOnly: ro } });
      if (!k.ok || !k.key) { await done(); return errorPage(k.error || "Could not create a key for this app.", 500); }
      const clientId = approved.request.clientId;
      // Reconnecting a registered (DCR) client replaces its earlier grant (the library revokes it), so the
      // earlier grant's key is turned off too. A KV get by name, not a KV list, which can lag a minute.
      // CIMD clients keep earlier grants (other installations share the client ID), and their keys.
      const ck = `rssd-client-key:${p.drive}:${clientId}`;
      if (!/^https:\/\//.test(clientId)) {
        const old = await env.OAUTH_KV.get(ck);
        if (old) await api("POST", `/api/keys/${old}/revoke`, { key: p.session });
      }
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request, userId: p.drive, scope,
        metadata: { keyId: k.id, keyName: name, folder: k.folder, readOnly: ro },
        props: { key: k.key, keyId: k.id, drive: p.drive },
      });
      if (!/^https:\/\//.test(clientId)) await env.OAUTH_KV.put(ck, k.id, { expirationTtl: 400 * 86400 });
      await done();
      approved.headers.set("location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
  } catch (e) {
    if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
    if (e instanceof AuthorizationError) return errorPage(e.description || "This authorization request is not valid.");
    if (e instanceof CimdFetchError) return errorPage("This app could not be verified: its client metadata could not be fetched.");
    throw e;
  }
  return null;
}
