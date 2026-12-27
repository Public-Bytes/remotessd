// Agent sign-up ("join"), a device-style flow, so the agent never sees the person's email link:
//   1. The agent: POST /api/join {email, agent}. The person gets an email with a link and a short code.
//      The agent gets {join_id, poll_secret, code, expires_in, interval} and shows the person the code.
//   2. The person opens the link (/join?token=...). The page signs them in with POST /api/join/open
//      (creating the account and drive if new), shows the agent's name and the code, and lets them choose
//      the whole drive or one folder, read-write or read-only. Approve or Deny: POST /api/join/decide.
//   3. The agent: POST /api/join/poll {join_id, poll_secret} every `interval` seconds. It answers pending,
//      denied, expired, or approved with an ordinary agent key, exactly once.
// An agent that already has a key asks for more with POST /api/join/widen (its key in Authorization, an optional
// folder to suggest): the same email, page and poll, and approving adds the chosen folder to that key instead
// of making a new one, so an agent that can keep only one key never loses what it had.
// Everything expires 15 minutes after step 1. Only hashes of the link token, the poll secret and the IP are
// stored. These calls aren't counted as operations; the emails are limited (email.js, emailGuard). Expired
// rows are removed by the cron (purgeExpired in src/ops.js).
import { sha, testKeyOk } from "./account-drive.js";
import { sendEmail, brandEmail, emailGuard, refusal, sendFailure, clientIp, ipHashOf } from "./email.js";
import { signIn } from "./signin.js";
import { mailName } from "./code-email.js";
import JOIN_TXT from "./join.txt";

const JOIN_TTL = 15 * 60 * 1000;
const INTERVAL = 5; // seconds between polls
const PER_EMAIL = 5, PER_IP = 20; // join requests per hour
const EMAIL_RE = /^[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}$/;
const CODE_ABC = "BCDFGHJKLMNPQRSTVWXZ"; // no vowels (no words), no look-alikes
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const hexr = (n) => [...rand(n)].map((x) => x.toString(16).padStart(2, "0")).join("");
const b64url = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const J = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const norm = (p) => "/" + String(p || "").split("/").filter(Boolean).join("/");

function code() {
  let s = "";
  while (s.length < 8) for (const b of rand(16)) if (b < 240 && s.length < 8) s += CODE_ABC[b % 20];
  return s.slice(0, 4) + "-" + s.slice(4);
}
// The public address of the app and API: one setting (PUBLIC_URL, e.g. https://app.remotessd.com),
// or this Worker's own origin when it isn't set.
export const publicUrl = (env, u) => String(env.PUBLIC_URL || u.origin).replace(/\/+$/, "");

// join.txt, the instructions an agent follows, with this deployment's API address filled in.
export function joinTxt(env, u) {
  const txt = JOIN_TXT.replaceAll("{{API_URL}}", publicUrl(env, u)).replaceAll("{{MCP_URL}}", env.MCP_URL || "https://mcp.remotessd.com/mcp");
  return new Response(txt, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" },
  });
}

// The agent's name is shown in an email and on the approval page, so keep it short and plain.
function agentName(v) {
  const s = String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return { error: "agent is required: a short name for this agent, like \"Claude Code on laptop\"" };
  if (s.length > 60) return { error: "agent must be 60 characters or fewer" };
  if (/https?:|www\.|[<>]|\.(com|net|org|io|ai|dev|app)\b/i.test(s)) return { error: "agent must be a plain name, not a web address" };
  return { name: s };
}

function statusOf(row, now) {
  if ((row.status === "pending" || row.status === "approved") && now >= row.expires) return "expired";
  return row.status;
}

// Returns a Response for /api/join routes, or null. keyStub(token) resolves a session key (see app.js).
export async function joinApi(req, env, u, path, keyStub) {
  if (!path.startsWith("/api/join")) return null;
  const db = env.DB, now = Date.now();
  const body = async () => { try { return await req.json(); } catch { return {}; } };

  // Starts a request: checks the limits, stores it and sends the email. widen: { key, from } for an agent
  // that already has a key.
  const start = async (email, name, widen) => {
    const ipHash = await ipHashOf(clientIp(req));
    const hour = now - 3600_000;
    const byEmail = await db.prepare("SELECT COUNT(*) AS n, MIN(created) AS first FROM joins WHERE email=? AND created>?").bind(email, hour).first();
    if (byEmail.n >= PER_EMAIL) {
      return J({ errno: "ERATE", error: "too many sign-up requests for this email; wait and try again", retry_after: Math.ceil((byEmail.first + 3600_000 - now) / 1000) }, 429);
    }
    if (ipHash) {
      const byIp = await db.prepare("SELECT COUNT(*) AS n, MIN(created) AS first FROM joins WHERE ip_hash=? AND created>?").bind(ipHash, hour).first();
      if (byIp.n >= PER_IP) {
        return J({ errno: "ERATE", error: "too many sign-up requests from this network; wait and try again", retry_after: Math.ceil((byIp.first + 3600_000 - now) / 1000) }, 429);
      }
    }
    const g = await emailGuard(env, req, email, "joins");
    if (g.status) return refusal(g);
    const id = "j_" + hexr(12), token = b64url(rand(32)), secret = b64url(rand(32)), c = code();
    await db.prepare("INSERT INTO joins(id,email,agent,code,link_hash,poll_hash,ip_hash,status,created,expires,new_addr,widen_key,widen_from,folder,drive) VALUES(?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?)")
      .bind(id, email, name, c, await sha(token), await sha(secret), ipHash, now, now + JOIN_TTL, g.isNew ? 1 : 0,
        widen ? widen.key : null, widen ? widen.from : null, widen && widen.folder ? widen.folder : null, widen ? widen.drive : null).run();
    const link = `${publicUrl(env, u)}/join?token=${token}`;
    const res = { join_id: id, poll_secret: secret, code: c, expires_in: JOIN_TTL / 1000, interval: INTERVAL };
    // Automated tests: with the TEST_KEY secret in x-test-key, the link comes back and no email is sent.
    if (await testKeyOk(env, req)) return J({ ...res, testLink: link });
    const nm = mailName(name);
    const what = widen ? `"${nm}" can already reach ${widen.from} on your remoteSSD drive and asks for more access` : `"${nm}" asked for access to your remoteSSD drive for ${email}`;
    try { await sendEmail(env, {
      to: email, subject: widen ? `Give an agent more access on remoteSSD (code ${c})` : `Approve an agent for remoteSSD (code ${c})`,
      text: `${what}.\n\nCode: ${c}\nCheck that your agent shows the same code.\n\n` +
        `Open this link to sign in and approve or deny it:\n${link}\n\nThe link works once and expires in 15 minutes. ` +
        `If you didn't just ask an agent for this, ignore this email: nothing changes unless you approve.\n`,
      html: brandEmail({
        intro: widen ? `<b>${nm}</b> can already reach <b>${widen.from}</b> on your remoteSSD drive and asks for more access. Open the link to sign in and choose what to add.`
          : `<b>${nm}</b> asked for access to your remoteSSD drive for <b>${email}</b>. Open the link to sign in and choose what it may reach.`,
        extra: `<div style="margin:0 0 24px;padding:14px 16px;border:1px solid #e3e4eb;border-radius:8px;background:#f6f6f8">
<div style="font-size:12px;color:#5b6074;margin-bottom:4px">Code. Check that your agent shows the same one.</div>
<div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:22px;font-weight:600;letter-spacing:2px">${c}</div></div>`,
        button: "Review and approve", link,
        foot: "The link works once and expires in 15 minutes. If you didn't just ask an agent for this, ignore this email: nothing changes unless you approve.",
      }),
    }); } catch (e) {
      const f = sendFailure(e);
      if (!f) throw e;
      await db.prepare("DELETE FROM joins WHERE id=?").bind(id).run();
      return refusal({ ...f, error: "We can't send sign-up emails right now; please try again later." });
    }
    return J(res);
  };

  if (path === "/api/join" && req.method === "POST") {
    const b = await body();
    const email = String(b.email || "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return J({ errno: "EINVAL", error: "email must be a valid email address" }, 400);
    const ag = agentName(b.agent);
    if (ag.error) return J({ errno: "EINVAL", error: ag.error }, 400);
    return start(email, ag.name);
  }

  // An agent that has a key asks for more access. The request goes to the key's person: the drive's owner,
  // or the team member the key belongs to.
  if (path === "/api/join/widen" && req.method === "POST") {
    const b = await body();
    const tk = ((req.headers.get("authorization") || "").match(/^Bearer\s+(\S+)$/i) || [])[1];
    const k = tk && await keyStub(tk);
    if (!k) return J({ errno: "EAUTH", error: "send your remoteSSD agent key as Authorization: Bearer <key>" }, 401);
    const who = await k.stub.op("whoami", {}, k.auth);
    if (who.status !== 200) return J(who, who.status);
    if (who.key.kind !== "agent") return J({ errno: "EINVAL", error: "only an agent key can ask for more access; a signed-in person can change access in Agent keys" }, 400);
    if (!who.key.folders || who.key.folders[0] === "/") {
      if (!who.key.readOnly) return J({ errno: "EEXIST", error: "this key already reaches the whole drive and can write" }, 409);
    }
    const email = who.key.member || (await db.prepare("SELECT email FROM accounts WHERE drive=?").bind(k.drive).first())?.email;
    if (!email) return J({ errno: "ENOENT", error: "no account for this drive" }, 404);
    const folder = b.folder ? norm(b.folder) : null;
    if (folder && folder.length > 1000) return J({ errno: "EINVAL", error: "folder path is too long" }, 400);
    return start(email, who.key.name, { key: who.key.id, from: who.key.folder, folder, drive: k.drive });
  }

  // The approval page opens the emailed link with this POST (a GET never uses it up, so mail scanners
  // can't). It signs the person in and returns the session and what the agent asked for.
  if (path === "/api/join/open" && req.method === "POST") {
    const b = await body();
    const linkHash = await sha(String(b.token || ""));
    const row = await db.prepare("UPDATE joins SET link_used=1 WHERE link_hash=? AND link_used=0 RETURNING *").bind(linkHash).first();
    if (!row) {
      // A used link signs no one in again, but it still names its request, so a page that is already signed
      // in as the request's email (checked by /api/join/info) can finish the approval.
      const used = await db.prepare("SELECT id, status, expires FROM joins WHERE link_hash=?").bind(linkHash).first();
      if (used) return J({ errno: "EUSED", error: "this link was already used to sign in", join_id: used.id, join_status: statusOf(used, now) }, 409);
      return J({ errno: "EAUTH", error: "this link was already used or isn't valid. Ask your agent to start again." }, 401);
    }
    const st = statusOf(row, now);
    if (st !== "pending") return J({ errno: "EEXPIRED", error: st === "expired" ? "this request expired. Ask your agent to start again." : `this request was already ${st}.` }, 410);
    const r = await signIn(env, row.email, req.cf && req.cf.continent ? req.cf : b.where);
    if (r.status !== 200) return J(r, r.status);
    const { status, ...s } = r;
    return J({ ...s, join: { id: row.id, agent: row.agent, code: row.code, email: row.email, status: st, expires: row.expires,
      folder: row.folder || "/", widen_from: row.widen_from || null } });
  }

  // The rest are the approval page's calls, with the person's session.
  const tok = ((req.headers.get("authorization") || "").match(/^Bearer\s+(\S+)$/i) || [])[1];
  const forPerson = async (id) => {
    const k = await keyStub(tok);
    if (!k) return { error: J({ errno: "EAUTH", error: "sign in first" }, 401) };
    const who = await k.stub.op("whoami", {}, k.auth);
    if (who.status !== 200) return { error: J(who, who.status) };
    if (who.key.kind !== "session") return { error: J({ errno: "EACCES", error: "approving an agent needs a signed-in session, not an agent key" }, 403) };
    const row = await db.prepare("SELECT * FROM joins WHERE id=?").bind(String(id || "")).first();
    // The request's email must be this session's person: the drive's owner, or a team member signed in to it.
    const ok = row && (who.key.member ? who.key.member === row.email && await db.prepare("SELECT 1 FROM members WHERE drive=? AND email=?").bind(k.drive, row.email).first()
      : (await db.prepare("SELECT drive FROM accounts WHERE email=?").bind(row.email).first())?.drive === k.drive);
    if (!ok) return { error: J({ errno: "ENOENT", error: "no such request for this account" }, 404) };
    return { row, drive: k.drive };
  };
  const view = (row) => ({ id: row.id, agent: row.agent, code: row.code, email: row.email, status: statusOf(row, now), expires: row.expires,
    folder: row.folder || "/", read_only: !!row.ro, widen_from: row.widen_from || null });

  // The person's requests waiting for approval, for the app's banner and Agent keys: requests for their email
  // that are for this drive (more access for one of its keys) or for no drive yet (a new agent).
  if (path === "/api/join/pending" && req.method === "GET") {
    const k = await keyStub(tok);
    if (!k) return J({ errno: "EAUTH", error: "sign in first" }, 401);
    const who = await k.stub.op("whoami", {}, k.auth);
    if (who.status !== 200) return J(who, who.status);
    if (who.key.kind !== "session") return J({ errno: "EACCES", error: "this needs a signed-in session, not an agent key" }, 403);
    const email = who.key.member || (await db.prepare("SELECT email FROM accounts WHERE drive=?").bind(k.drive).first())?.email;
    if (!email) return J({ requests: [] });
    const rows = (await db.prepare("SELECT * FROM joins WHERE email=? AND status='pending' AND expires>? AND (drive IS NULL OR drive=?) ORDER BY created DESC LIMIT 20")
      .bind(email, now, k.drive).all()).results;
    return J({ requests: rows.map(view) });
  }

  if (path === "/api/join/info" && req.method === "GET") {
    const p = await forPerson(u.searchParams.get("id"));
    return p.error || J(view(p.row));
  }

  if (path === "/api/join/decide" && req.method === "POST") {
    const b = await body();
    const p = await forPerson(b.join_id);
    if (p.error) return p.error;
    const st = statusOf(p.row, now);
    if (st !== "pending") return J({ errno: "EEXPIRED", error: st === "expired" ? "this request expired. Ask your agent to start again." : `this request was already ${st}.`, ...view(p.row) }, 410);
    if (!b.approve) {
      await db.prepare("UPDATE joins SET status='denied' WHERE id=? AND status='pending'").bind(p.row.id).run();
      return J({ ...view(p.row), status: "denied" });
    }
    const folder = norm(b.folder || "/");
    if (folder.length > 1000) return J({ errno: "EINVAL", error: "folder path is too long" }, 400);
    const r = await db.prepare("UPDATE joins SET status='approved', drive=?, folder=?, ro=? WHERE id=? AND status='pending' AND expires>? RETURNING *")
      .bind(p.drive, folder, b.read_only ? 1 : 0, p.row.id, now).first();
    if (!r) return J({ errno: "EEXPIRED", error: "this request is no longer pending" }, 410);
    if (r.widen_key) { // more access for a key the agent has: change that key now; the agent's poll then says so
      let w;
      try { w = await env.DRIVE.get(env.DRIVE.idFromName(p.drive)).op("widen_key", { id: r.widen_key, folder, readOnly: !!b.read_only }, { internal: true }); } catch { w = { status: 500 }; }
      if (w.status !== 200) {
        await db.prepare("UPDATE joins SET status='pending' WHERE id=?").bind(r.id).run();
        return J({ errno: w.errno || "EIO", error: w.status === 404 ? "the agent's key was turned off, so there is nothing to add to; ask the agent to start again" : "couldn't change the agent's key; try again" }, w.status === 404 ? 410 : 500);
      }
      await db.prepare("UPDATE joins SET key_id=? WHERE id=?").bind(r.widen_key, r.id).run();
      return J({ ...view(r), folders: w.folders, read_only: w.readOnly });
    }
    return J(view(r));
  }

  if (path === "/api/join/poll" && req.method === "POST") {
    const b = await body();
    const row = await db.prepare("SELECT * FROM joins WHERE id=?").bind(String(b.join_id || "")).first();
    if (!row || row.poll_hash !== await sha(String(b.poll_secret || ""))) return J({ errno: "ENOENT", error: "unknown join_id or wrong poll_secret" }, 404);
    const st = row.widen_key && row.status !== "pending" ? row.status : statusOf(row, now); // an approved widen already changed the key
    let st2 = null;
    if (st === "pending") return J({ status: "pending", interval: INTERVAL, expires_in: Math.max(0, Math.ceil((row.expires - now) / 1000)) });
    if (st === "denied") return J({ status: "denied", error: "the person denied this request" });
    if (st === "expired") return J({ status: "expired", error: "the request expired before it was approved; start again with POST /api/join" });
    if (st === "delivered" && row.widen_key) st2 = "again";
    if (st === "delivered" && !row.widen_key) return J({ status: "used", error: "the key was already handed out for this request; start again if you lost it" }, 410);
    if (row.widen_key && (st === "approved" || st2 === "again")) { // more access was added to the key the agent already has; no new key
      await db.prepare("UPDATE joins SET status='delivered' WHERE id=? AND status='approved'").bind(row.id).run();
      return J({ status: "approved", key: null, widened: true, key_id: row.widen_key, added: row.folder || "/", read_only: !!row.ro,
        note: "your existing key now reaches this too; keep using it (call whoami to see everything it reaches)" });
    }
    // approved: hand out the key once. The status change is the single-use guard.
    const claimed = await db.prepare("UPDATE joins SET status='delivered' WHERE id=? AND status='approved' RETURNING *").bind(row.id).first();
    if (!claimed) return J({ status: "used", error: "the key was already handed out for this request" }, 410);
    const stub = env.DRIVE.get(env.DRIVE.idFromName(claimed.drive));
    let k;
    // Approved by a team member (the request's email isn't the drive owner's): the key is labeled as theirs.
    const owner = await db.prepare("SELECT email FROM accounts WHERE drive=?").bind(claimed.drive).first();
    const member = owner && owner.email !== claimed.email ? claimed.email : null;
    try { k = await stub.op("join_key", { name: claimed.agent, folder: claimed.folder, readOnly: !!claimed.ro, member }, { internal: true }); } catch (e) { k = { status: 500 }; }
    if (k.status !== 200) { // let the agent poll again
      await db.prepare("UPDATE joins SET status='approved' WHERE id=?").bind(row.id).run();
      return J({ errno: "EIO", error: "couldn't create the key; poll again" }, 500);
    }
    await db.prepare("UPDATE joins SET key_id=? WHERE id=?").bind(k.id, row.id).run();
    const base = publicUrl(env, u);
    return J({ status: "approved", key: k.key, key_id: k.id, key_name: k.name, drive: k.drive, folder: k.folder, read_only: k.readOnly,
      api_url: base, mcp_url: env.MCP_URL || null, keys_url: `${base}/keys` });
  }
  return null;
}
