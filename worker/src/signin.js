// Signing a person in once their email is proven (a sign-in link, or an agent sign-up link): creates the
// account and its drive the first time, and adds a 30-day session key (or a shorter one, `ttl` seconds).
import { sha } from "./account-drive.js";
import { log, count } from "./obs.js";

const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const b64url = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Durable Object location hint from where the request came from (the user's browser when they click the link).
export function hintFor(cf) {
  if (!cf || !cf.continent) return undefined;
  const lon = Number(cf.longitude);
  if (["AE", "SA", "QA", "BH", "KW", "OM", "IL", "JO", "IQ", "IR", "LB", "SY", "YE", "EG"].includes(cf.country)) return "me";
  switch (cf.continent) {
    case "NA": return lon < -100 ? "wnam" : "enam";
    case "SA": return "sam";
    case "EU": return lon > 15 ? "eeur" : "weur";
    case "AS": return "apac";
    case "OC": return "oc";
    case "AF": return "afr";
  }
  return undefined;
}

// `where` is the request's cf object (or the browser's location relayed by another remoteSSD Worker).
// Returns { status, session, drive, created, region, colo, account } or an error { status, errno, error }.
export async function signIn(env, email, where, ttl = null) {
  const db = env.DB, now = Date.now();
  let acct = await db.prepare("SELECT * FROM accounts WHERE email=?").bind(email).first();
  let created = false;
  const hint = hintFor(where);
  if (!acct) {
    const max = Number(env.MAX_ACCOUNTS || 0);
    if (max && (await db.prepare("SELECT COUNT(*) AS n FROM accounts").first()).n >= max) return { status: 503, errno: "EFULL", error: "sign-ups are closed on this deployment" };
    const id = hex(rand(8)), drive = hex(rand(10));
    await db.prepare("INSERT OR IGNORE INTO accounts(id,email,drive,plan,seats,region,created) VALUES(?,?,?,'free',1,?,?)").bind(id, email, drive, hint || null, now).run();
    acct = await db.prepare("SELECT * FROM accounts WHERE email=?").bind(email).first();
    created = acct.id === id;
    if (created) { count("accounts"); log("info", "account_created", { account: id, drive, region: hint || null }); }
  }
  // The first touch of a new drive's Durable Object carries the location hint, which fixes its region.
  const session = `rssd_${acct.drive}_${b64url(rand(32))}`;
  const id = env.DRIVE.idFromName(acct.drive);
  const stub = env.DRIVE.get(id, created && hint ? { locationHint: hint } : undefined);
  const r = await stub.op("signin", { drive: acct.drive, account: acct.id, plan: acct.plan, seats: acct.seats, hint, h: await sha(session), ttl }, { internal: true });
  return { status: 200, session, drive: acct.drive, created, region: acct.region, colo: r.colo,
    account: { id: acct.id, email: acct.email, plan: acct.plan, seats: acct.seats } };
}
