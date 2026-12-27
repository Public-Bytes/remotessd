// OAuth sign-in and consent pages of the MCP server (the authorization endpoint the OAuth library leaves
// to the app). The flow:
//   GET  /authorize           the library checks the client's request; we keep it in KV for 30 minutes,
//                             bind it to this browser with a cookie, and ask for an email address
//   POST /authorize/email     the drive Worker emails a one-time sign-in link that opens /authorize/verify
//   POST /authorize/oauth     or: Google or GitHub sign-in on the drive Worker, which returns to /authorize/verify
//   GET  /authorize/verify    the link's page; it posts the token (a GET never uses up the link)
//   POST /authorize/verify    signs in (a 30-day session) and shows the consent page: whole drive or one
//                             folder, read-only or read-write. The session is remembered in KV and bound to
//                             this browser by a cookie, so a later /authorize here goes straight to the
//                             consent page while the drive still accepts the session.
//   POST /authorize/switch    "Use a different account": ends the remembered session and shows the sign-in page
//   POST /authorize/consent   creates an agent key "MCP: <client>" with that scope (the session stays) and
//                             sends the browser back to the client with an authorization code. The key is
//                             kept (encrypted) in the grant's props; access tokens carry it to the drive.
//   GET  /authorize/loopback  for a client whose redirect is a loopback address (a CLI waiting on
//                             http://127.0.0.1:<port>/callback): the callback URL the browser was sent to, once,
//                             for 10 minutes after approval, looked up by the request's state. When the person
//                             approves on another device (a phone, or a laptop that reaches the CLI over SSH),
//                             the browser can't reach that address; the CLI's agent fetches the URL here and
//                             opens it on the CLI's machine. The code in it is useless without the client's PKCE
//                             verifier, and only requests with an S256 challenge and a state of 16+ characters
//                             are kept.
import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { ICON_URL } from "./icon.js";
import { card } from "../../worker/src/page.js";

const PENDING_TTL = 30 * 60; // seconds
const SESSION_TTL = 30 * 86400; // the longest session the drive Worker issues
const COOKIE = "__Host-rssd-signin";
const REMEMBER = "__Host-rssd-me";
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rid = () => [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, "0")).join("");
const SAFE_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
  "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" };

function page(title, body, { status = 200, headers } = {}) {
  const h = new Headers(headers);
  for (const [k, v] of Object.entries(SAFE_HEADERS)) if (!h.has(k)) h.set(k, v);
  return card(title, body, { status, headers: h, icon: ICON_URL });
}
const errorPage = (msg, status = 400) => page("remoteSSD sign-in", `<h1>Sign-in stopped</h1><p class="error" role="alert">${esc(msg)}</p>`, { status });

const cookieOf = (req, name = COOKIE) => ((req.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([0-9a-f]{36})`)) || [])[1] || null;
const setCookie = (name, value, maxAge) => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
const mkey = (id) => `rssd-me:${id}`;
const pkey = (id) => `rssd-signin:${id}`;
async function loadPending(req, env, id) {
  if (!id || cookieOf(req) !== id) return null; // the flow must finish in the browser that started it
  return env.OAUTH_KV.get(pkey(id), "json");
}
const savePending = (env, id, p) => env.OAUTH_KV.put(pkey(id), JSON.stringify(p), { expirationTtl: PENDING_TTL });

const LOOPBACK_TTL = 10 * 60; // seconds
const isLoopback = (uri) => { try { return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(uri).hostname); } catch { return false; } };
const lkey = async (state) => "rssd-loopback:" + [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state)))]
  .map((b) => b.toString(16).padStart(2, "0")).join("");
// A phone can't be running the CLI that waits on the loopback address, so sending its browser there only
// shows a connection error.
const isPhone = (req) => /Mobi|Android|iPhone|iPad/i.test(req.headers.get("user-agent") || "");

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
  const other = buttons ? `<form method="post" action="/authorize/oauth" class="stack"><input type="hidden" name="p" value="${id}">${buttons}</form><div class="or">or</div>` : "";
  return page("Connect to remoteSSD", `${ts.head}<h1>Connect ${esc(details.clientName)} to your drive</h1>
<p class="muted">Sign in to remoteSSD. You'll choose what it can reach on the next step. New to remoteSSD? Signing in creates your account and drive.</p>
${note}${other}<form method="post" action="/authorize/email" id="signin"><input type="hidden" name="p" value="${id}">
<label class="field">Email<input type="email" name="email" required autocomplete="email" value="${esc(p.email || "")}" placeholder="you@example.com"></label>
${ts.widget}<button class="primary">Email me a sign-in code</button></form>${ts.script}`);
}

function consentPage(details, handle, id, p, folders) {
  const origin = details.clientDomain
    ? `Published by <strong>${esc(details.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  // A real dropdown of the drive's top-level folders (a datalist only suggests while typing, and phone
  // browsers don't show it), with "Another folder" for a path typed by hand.
  const pick = folders.length ? `<select name="folder_pick" aria-label="Folder">${folders.map((f) => `<option value="${esc(f)}">${esc(f)}</option>`).join("")}<option value="">Another folder (type its path)</option></select>` : "";
  return page("Allow access?", `<h1>Allow ${esc(details.clientName)} to use your drive?</h1>
<p class="muted">Signed in as <strong>${esc(p.email)}</strong>. ${origin} Access will be sent to <strong>${esc(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? `<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>` : ""}
<form method="post" action="/authorize/consent"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="p" value="${id}">
<fieldset><legend>What it can reach</legend>
<label class="opt"><input type="radio" name="where" value="all" checked><span>The whole drive</span></label>
<label class="opt"><input type="radio" name="where" value="folder"><span class="opt-body"><span>One folder<span class="tiny">It can't see anything outside it.</span></span>
${pick}<input type="text" name="folder" placeholder="/projects/site" autocomplete="off" aria-label="Folder path"${folders.length ? " hidden" : ""}></span></label></fieldset>
<fieldset><legend>What it can do</legend>
<label class="opt"><input type="radio" name="mode" value="rw" checked><span>Read and change files</span></label>
<label class="opt"><input type="radio" name="mode" value="ro"><span>Only read files</span></label></fieldset>
<div class="actions"><button name="decision" value="deny">Deny</button><button class="primary" name="decision" value="approve">Allow</button></div>
<p class="tiny">This creates an agent key named "MCP: ${esc(details.clientName.slice(0, 80))}". Turn it off any time in Agent keys, and the app loses access at once.</p></form>
<form method="post" action="/authorize/switch"><input type="hidden" name="p" value="${id}"><button>Use a different account</button></form>
<script>(()=>{const q=(s)=>document.querySelector(s),one=()=>{q('[name=where][value=folder]').checked=true},t=q('[name=folder]'),s=q('[name=folder_pick]');
t.addEventListener('focus',one);if(s){s.addEventListener('focus',one);s.addEventListener('change',()=>{one();t.hidden=s.value!=="";if(!t.hidden)t.focus()})}})()</script>`, {});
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
      const p = { req: authReq, created: Date.now() };
      const me = cookieOf(req, REMEMBER);
      const mine = me && await env.OAUTH_KV.get(mkey(me), "json");
      let res, clear = false;
      if (mine) {
        const r = await api("GET", "/api/me", { key: mine.session });
        if (r.ok) Object.assign(p, mine);
        else if (r.status < 500) { await env.OAUTH_KV.delete(mkey(me)); clear = true; } // the drive no longer accepts it
      }
      await savePending(env, id, p);
      res = p.session ? await showConsent(env, oauth, p, id) : signinForm(env, {}, details, id, "", await providerLinks(env));
      res.headers.append("set-cookie", setCookie(COOKIE, id, PENDING_TTL));
      if (clear) res.headers.append("set-cookie", setCookie(REMEMBER, "", 0));
      return res;
    }
    if (u.pathname === "/authorize/loopback" && req.method === "GET") {
      const state = u.searchParams.get("state") || "";
      const json = (body, status) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
      if (state.length < 16) return json({ status: "unknown", error: "state is missing or too short" }, 400);
      const k = await lkey(state);
      const callback = await env.OAUTH_KV.get(k);
      if (!callback) return json({ status: "waiting", retry_after: 3 }, 404);
      await env.OAUTH_KV.delete(k);
      return json({ status: "approved", callback }, 200);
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
      return page("Check your email", `<h1>Check your email</h1><p class="muted">Enter the six-digit code we sent to <strong>${esc(email)}</strong>. It expires in 15 minutes.</p>
<form method="post" action="/authorize/verify"><input type="hidden" name="p" value="${esc(id)}">
<label class="field">Sign-in code<input class="code" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" autofocus required></label>
<button class="primary">Continue</button></form>`);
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
<input type="hidden" name="token" value="${esc(token)}"><h1>Signing in…</h1><noscript><button class="primary">Continue</button></noscript></form>
<script>document.forms[0].submit()</script>`);
    }

    if (u.pathname === "/authorize/verify" && req.method === "POST") {
      const p = await loadPending(req, env, id);
      if (!p) return errorPage(gone);
      let remembered = null;
      if (!p.session) {
        const cf = req.cf || {};
        const r = await api("POST", "/api/auth/verify", { body: { ...(p.challenge ? { challenge: p.challenge, code: String(form.get("code") || "") } : { token: String(form.get("token") || "") }), ttl: SESSION_TTL,
          where: { continent: cf.continent, longitude: cf.longitude, country: cf.country } } });
        if (!r.ok || !r.session) return errorPage(r.error || "Sign-in failed.", r.status >= 500 ? r.status : 401);
        Object.assign(p, { session: r.session, drive: r.drive, email: r.account && r.account.email });
        await savePending(env, id, p);
        remembered = rid();
        await env.OAUTH_KV.put(mkey(remembered), JSON.stringify({ session: p.session, drive: p.drive, email: p.email }), { expirationTtl: SESSION_TTL });
      }
      const res = await showConsent(env, oauth, p, id);
      if (remembered) res.headers.append("set-cookie", setCookie(REMEMBER, remembered, SESSION_TTL));
      return res;
    }

    if (u.pathname === "/authorize/switch" && req.method === "POST") {
      const p = await loadPending(req, env, id);
      if (!p) return errorPage(gone);
      const me = cookieOf(req, REMEMBER);
      if (me) {
        const mine = await env.OAUTH_KV.get(mkey(me), "json");
        if (mine) await api("POST", "/api/auth/logout", { key: mine.session });
        await env.OAUTH_KV.delete(mkey(me));
      }
      for (const k of ["session", "drive", "email", "challenge"]) delete p[k];
      await savePending(env, id, p);
      const res = signinForm(env, {}, await oauth.describeConsent(p.req), id, "", await providerLinks(env));
      res.headers.append("set-cookie", setCookie(REMEMBER, "", 0));
      return res;
    }

    if (u.pathname === "/authorize/consent" && req.method === "POST") {
      const p = await loadPending(req, env, id);
      if (!p || !p.session) return errorPage(gone);
      const handle = String(form.get("handle") || "");
      const done = () => env.OAUTH_KV.delete(pkey(id));
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(req, handle);
        await done();
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const ro = form.get("mode") === "ro";
      const picked = String(form.get("folder_pick") || "");
      const folder = form.get("where") === "folder" ? (picked || String(form.get("folder") || "")).trim() : "/";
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
      const r = approved.request;
      if (isLoopback(r.redirectUri) && r.codeChallengeMethod === "S256" && (r.state || "").length >= 16) {
        await env.OAUTH_KV.put(await lkey(r.state), redirectTo, { expirationTtl: LOOPBACK_TTL });
        if (isPhone(req)) {
          const res = page("Approved", `<h1>Approved</h1><p class="muted">${esc(details.clientName)} can now use your drive. Go back to your agent; it finishes connecting on its own computer.</p>
<p class="tiny">If it's still waiting after a minute, copy this link and paste it to your agent.</p>
<label class="field">Link for your agent<input id="cb" readonly value="${esc(redirectTo)}" onclick="this.select()" style="font:12px ui-monospace,monospace"></label>
<button class="primary" id="copy" type="button">Copy link</button>
<script>document.getElementById("copy").onclick=async(e)=>{const i=document.getElementById("cb");try{await navigator.clipboard.writeText(i.value)}catch{i.select();document.execCommand("copy")}e.target.textContent="Copied"}</script>`);
          for (const [k, v] of approved.headers) if (k !== "location") res.headers.append(k, v);
          return res;
        }
      }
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
