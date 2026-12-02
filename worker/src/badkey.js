// Clients that keep sending wrong keys are refused at the Worker, without waking a drive (src/app.js).
// Wrong-key answers are counted per network (client IP) and drive, so a client with a stale key blocks only
// its own drive from its network, not everyone behind the same address; and the different drives a network
// sends wrong keys for are counted, which limits guessing across drives. Each Worker isolate counts on its
// own; the drive counts the wrong keys it sees from each network exactly (AccountDrive.badKeyCount); the
// optional rate-limit bindings AUTH_RL (per network and drive) and AUTH_IP_RL (per network) add counts
// shared across the Cloudflare location, which are approximate and only ever block sooner.
const PAIR_LIMIT = 20, IP_LIMIT = 60, WINDOW_MS = 60_000;
const COUNTS = new Map(); // "<ip> <drive>" or "<ip>" -> { n, until }: wrong keys (pair) or drives (ip) this minute
const BLOCKED = new Map(); // "<ip> <drive>" or "<ip>" -> refused until
const trim = (m) => { if (m.size > 10000) m.clear(); };
function more(k, now) {
  let c = COUNTS.get(k);
  if (!c || c.until <= now) { c = { n: 0, until: now + WINDOW_MS }; COUNTS.set(k, c); trim(COUNTS); }
  return ++c.n;
}
const shared = async (rl, key) => { try { return !!rl && !(await rl.limit({ key })).success; } catch { return false; } };

// After a 401 or 429 from the drive: counts a wrong key, or blocks when the drive says ERATE (its own count
// of wrong keys from this network, see AccountDrive.badKeyCount). Returns the answer to send.
export async function badKey(env, ip, drive, res) {
  const now = Date.now(), pair = ip + " " + drive;
  const block = (k) => { BLOCKED.set(k, now + WINDOW_MS); trim(BLOCKED); };
  if (res.status === 429) {
    let b = null;
    try { b = await res.clone().json(); } catch {}
    if (!b || b.errno !== "ERATE") return res;
    block(pair);
    return refusal(b.error, Number(b.retry_after) || 60);
  }
  const n = more(pair, now);
  if (n > PAIR_LIMIT || await shared(env.AUTH_RL, "badkey:" + pair)) block(pair);
  if (n === 1 && (more(ip, now) > IP_LIMIT || await shared(env.AUTH_IP_RL, "badkeyip:" + ip))) block(ip);
  return res;
}
const refusal = (error, s) => Response.json({ errno: "ERATE", error, retry_after: s }, { status: 429, headers: { "cache-control": "no-store", "retry-after": String(s) } });

// Before a request with a key reaches its drive: the refusal, or null.
export function badKeyBlock(ip, drive) {
  if (!BLOCKED.size) return null;
  const now = Date.now();
  for (const [k, error] of [[ip, "too many requests with wrong keys from your network; wait a minute"],
    [ip + " " + drive, "too many requests with a wrong key for this drive from your network; wait a minute"]]) {
    const until = BLOCKED.get(k);
    if (until > now) return refusal(error, Math.ceil((until - now) / 1000));
    if (until) BLOCKED.delete(k);
  }
  return null;
}
