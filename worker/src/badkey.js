// Wrong keys, per isolate: "<ip> <drive>" or "<ip>" -> refused at the Worker until then, without waking a drive.
// AUTH_RL counts wrong-key answers per network and drive, so a client with a stale key blocks only its own
// drive from its network, not everyone behind the same address. AUTH_IP_RL counts the different drives a
// network sends wrong keys for, which limits guessing across drives. Both rate-limit bindings are optional.
const BAD_KEY = new Map();
const BAD_PAIRS = new Map(); // "<ip> <drive>" -> until when it is already counted in AUTH_IP_RL
const BLOCK_MS = 60_000;
export async function badKey(env, ip, drive) {
  const now = Date.now(), pair = ip + " " + drive;
  const block = (k) => { BAD_KEY.set(k, now + BLOCK_MS); if (BAD_KEY.size > 10000) BAD_KEY.clear(); };
  try {
    if (env.AUTH_RL && !(await env.AUTH_RL.limit({ key: "badkey:" + pair })).success) block(pair);
    if (env.AUTH_IP_RL && !(BAD_PAIRS.get(pair) > now)) {
      BAD_PAIRS.set(pair, now + BLOCK_MS);
      if (BAD_PAIRS.size > 10000) BAD_PAIRS.clear();
      if (!(await env.AUTH_IP_RL.limit({ key: "badkeyip:" + ip })).success) block(ip);
    }
  } catch {}
}
export function badKeyBlock(ip, drive) {
  if (!BAD_KEY.size) return null;
  const now = Date.now();
  for (const [k, error] of [[ip, "too many requests with wrong keys from your network; wait a minute"],
    [ip + " " + drive, "too many requests with a wrong key for this drive from your network; wait a minute"]]) {
    const until = BAD_KEY.get(k);
    if (until > now) {
      const s = Math.ceil((until - now) / 1000);
      return Response.json({ errno: "ERATE", error, retry_after: s }, { status: 429, headers: { "cache-control": "no-store", "retry-after": String(s) } });
    }
    if (until) BAD_KEY.delete(k);
  }
  return null;
}
