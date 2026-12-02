// Probe and state logic of the uptime monitor, kept free of Workers imports so it runs under plain Node in tests.

export const parse = (s, d) => { try { return JSON.parse(s || ""); } catch { return d; } };

export async function probe(t, fetcher = fetch, timeoutMs = 10000) {
  const t0 = Date.now();
  try {
    const r = await fetcher(t.url, { method: t.method || "GET", redirect: "manual", signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "remotessd-uptime" } });
    const text = await r.text();
    const ok = r.status === (t.status || 200) && (!t.body || text.includes(t.body));
    return { ok, code: r.status, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, code: 0, ms: Date.now() - t0, error: String((e && e.name) || e).slice(0, 60) };
  }
}

// Pure state step: previous state + this run's results -> new state and the changes to report.
export function step(prev, results, failRuns, now) {
  const next = {}, changes = [];
  for (const r of results) {
    const p = prev[r.name] || { fails: 0, down: false };
    const s = { fails: r.ok ? 0 : p.fails + 1, down: p.down, since: p.since };
    if (!r.ok && !p.down && s.fails >= failRuns) { s.down = true; s.since = now; changes.push({ ...r, change: "down" }); }
    if (r.ok && p.down) { s.down = false; changes.push({ ...r, change: "up", downSince: p.since }); delete s.since; }
    next[r.name] = s;
  }
  return { next, changes };
}

export function message(changes, results, now) {
  const down = changes.filter((c) => c.change === "down").map((c) => c.name);
  const up = changes.filter((c) => c.change === "up").map((c) => c.name);
  const subject = down.length ? `remoteSSD DOWN: ${down.join(", ")}` : `remoteSSD recovered: ${up.join(", ")}`;
  const line = (r) => `${r.ok ? "up  " : "DOWN"}  ${r.name}  ${r.url}  HTTP ${r.code || "no answer"}${r.error ? " (" + r.error + ")" : ""}  ${r.ms} ms`;
  const text = [`Checked ${new Date(now).toISOString()}.`, "",
    ...changes.map((c) => c.change === "down" ? `${c.name} is down.` : `${c.name} is back up (down since ${new Date(c.downSince).toISOString()}).`),
    "", "All targets:", ...results.map(line)].join("\n");
  return { subject, text };
}
