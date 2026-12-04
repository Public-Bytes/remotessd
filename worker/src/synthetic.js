// Real-path check for GET /__synthetic (docs/operations.md, "Real-path check"). /__health only runs a D1
// query, so it stays green when drives or the chunk bucket are broken. This runs the same three things a
// client does, as a dedicated test drive's key (secret SYNTH_KEY), through the Worker's own routing and
// key check: stat, a small read of a file stored in R2, and a change-feed connection.
// The first run writes the canary file (over the 64 KiB inline limit, so its bytes are R2 chunks).
const CANARY = "/.synthetic/canary.bin", SIZE = 100_000, TTL = 120_000;
let last = { at: 0, key: "" }; // the last pass: reused for TTL, for the same key, so monitors don't use up the test drive's operations

export async function synthetic(env, origin, run) {
  const body = env.SYNTH_KEY && last.key === env.SYNTH_KEY && Date.now() - last.at < TTL ? { ok: true } : await check(env, origin, run);
  if (body.ok) last = { at: Date.now(), key: env.SYNTH_KEY };
  return Response.json(body, { status: body.ok ? 200 : 503, headers: { "cache-control": "no-store" } });
}

export async function check(env, origin, run) {
  if (!env.SYNTH_KEY) return { ok: false, failed: "SYNTH_KEY is not set" };
  const call = (op, q, init) => run(new Request(`${origin}/d/-/${op}?` + new URLSearchParams(q), { ...init, headers: { authorization: "Bearer " + env.SYNTH_KEY, ...(init && init.headers) } }));
  let step = "stat";
  try {
    let r = await call("stat", { path: CANARY });
    if (r.status === 404) {
      step = "write";
      const w = await call("write", { path: CANARY }, { method: "POST", body: new Uint8Array(SIZE).map((_, i) => (i * 7 + (i >> 8)) & 255) });
      if (w.status !== 200) return { ok: false, failed: step, status: w.status };
      step = "stat";
      r = await call("stat", { path: CANARY });
    }
    const st = r.status === 200 ? await r.json() : null;
    if (!st || st.size !== SIZE || st.inline) return { ok: false, failed: step, status: r.status };
    step = "read";
    r = await call("read", { path: CANARY, off: 50_000, len: 16 });
    if (r.status !== 206 || (await r.arrayBuffer()).byteLength !== 16) return { ok: false, failed: step, status: r.status };
    step = "watch";
    r = await call("watch", {}, { headers: { upgrade: "websocket" } });
    if (r.status !== 101 || !r.webSocket) return { ok: false, failed: step, status: r.status };
    r.webSocket.accept(); r.webSocket.close(1000, "done");
    return { ok: true };
  } catch (e) {
    return { ok: false, failed: step, error: String((e && e.message) || e).slice(0, 100) };
  }
}
