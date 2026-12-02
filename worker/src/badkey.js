// Clients that keep sending wrong keys are refused at the Worker, without waking a drive (src/app.js).
// Wrong-key answers are counted per network (client IP) and drive, so a client with a stale key blocks only
// its own drive from its network, not everyone behind the same address; and the different drives a network
// sends wrong keys for are counted, which limits guessing across drives. Each Worker isolate counts on its
// own; the optional rate-limit bindings AUTH_RL (per network and drive) and AUTH_IP_RL (per network) add
// counts shared across the Cloudflare location, which are approximate and only ever block sooner.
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

// After a wrong-key answer (401) from the drive.
export async function badKey(env, ip, drive) {
  const now = Date.now(), pair = ip + " " + drive;
  const block = (k) => { BLOCKED.set(k, now + WINDOW_MS); trim(BLOCKED); };
  const n = more(pair, now);
  if (n > PAIR_LIMIT || await shared(env.AUTH_RL, "badkey:" + pair)) block(pair);
  if (n === 1 && (more(ip, now) > IP_LIMIT || await shared(env.AUTH_IP_RL, "badkeyip:" + ip))) block(ip);
}

// Before a request with a key reaches its drive: the refusal, or null.
export function badKeyBlock(ip, drive) {
  if (!BLOCKED.size) return null;
  const now = Date.now();
  for (const [k, error] of [[ip, "too many requests with wrong keys from your network; wait a minute"],
    [ip + " " + drive, "too many requests with a wrong key for this drive from your network; wait a minute"]]) {
    const until = BLOCKED.get(k);
    if (until > now) {
      const s = Math.ceil((until - now) / 1000);
      return Response.json({ errno: "ERATE", error, retry_after: s }, { status: 429, headers: { "cache-control": "no-store", "retry-after": String(s) } });
    }
    if (until) BLOCKED.delete(k);
  }
  return null;
}
