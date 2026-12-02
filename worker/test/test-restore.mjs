// Point-in-time restore tests against a deployed drive Worker (wrangler.dev.jsonc): a restore to time T keeps
// every change made by T and nothing after it, and the undo bookmark it returns brings the later changes back.
// Usage: BASE=https://... DRIVE_KEY=<dev x-key> [GAPS=1,2,5,40] node worker/test/test-restore.mjs
// With SESSION_KEY=<session key> it runs on that account's drive instead of the dev drive "main".
const { BASE, DRIVE_KEY, SESSION_KEY: SESSION } = process.env;
const GAPS = (process.env.GAPS || "1,2,5,40").split(",").map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, m, extra) => { console.log(`${c ? "ok  " : "FAIL"} ${m}${extra !== undefined ? "  " + JSON.stringify(extra) : ""}`); if (!c) fails++; };
const run = Date.now().toString(36);

async function d(op, q = {}, init = {}) {
  const headers = SESSION ? { authorization: "Bearer " + SESSION } : { "x-key": DRIVE_KEY };
  // A restore restarts the drive; a request that meets the restart is retried.
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(`${BASE}/d/${SESSION ? "-" : "main"}/${op}?` + new URLSearchParams(q), { method: init.method || "GET", headers, body: init.body });
      const t = await r.text();
      let j = null; try { j = JSON.parse(t); } catch {}
      if (r.status >= 500 && op !== "restore" && i < 5) { await sleep(500); continue; }
      return { status: r.status, j, t };
    } catch (e) { if (i >= 5) throw e; await sleep(500); }
  }
}
const write = (path, data) => d("write", { path }, { method: "POST", body: data });
const exists = async (path) => (await d("stat", { path })).status === 200;

// The drive's clock against ours, from the mtime a save returns (the middle of the request).
let offset = 0;
{
  const xs = [];
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now(), r = await write(`/restore-${run}/clock.txt`, String(i)), t1 = Date.now();
    xs.push(r.j.mtime - (t0 + t1) / 2);
  }
  offset = Math.round(xs.sort((a, b) => a - b)[1]);
  console.log(`clock offset to the drive: ${offset} ms`);
}
const now = () => Date.now() + offset;

for (const [i, g] of GAPS.entries()) {
  const A = `/restore-${run}/A${i}-${g}s.txt`, B = `/restore-${run}/B${i}-${g}s.txt`;
  ok((await write(A, "a")).status === 200, `gap ${g} s: wrote A`);
  await sleep(200);
  const T = now();
  await sleep(g * 1000);
  ok((await write(B, "b")).status === 200, `gap ${g} s: wrote B ${g} s after T`);
  const r = await d("restore", { t: T }, { method: "POST" });
  ok(r.status === 200 && r.j.how === "recorded" && r.j.exact === true && r.j.at <= T, `gap ${g} s: restore to T used a recorded point`, r.j && { how: r.j.how, exact: r.j.exact, atBeforeT: r.j.at - T });
  await sleep(1000);
  const a = await exists(A), b = await exists(B);
  ok(a && !b, `gap ${g} s: after the restore A is there and B is not`, { A: a, B: b });
  const u = await d("restore", { bookmark: r.j.undo }, { method: "POST" });
  ok(u.status === 200 && u.j.how === "bookmark", `gap ${g} s: undo with the returned bookmark`, u.j);
  await sleep(1000);
  const a2 = await exists(A), b2 = await exists(B);
  ok(a2 && b2, `gap ${g} s: after the undo A and B are both there`, { A: a2, B: b2 });
}

// Bad input.
ok((await d("restore", { t: now() })).status === 405, "a restore needs POST");
ok((await d("restore", { bookmark: "not a bookmark!" }, { method: "POST" })).status === 400, "a malformed bookmark: 400");
ok((await d("restore", { t: Date.now() - 31 * 86400_000 }, { method: "POST" })).status === 400, "a time more than 30 days ago: 400");
ok((await d("restore", {}, { method: "POST" })).status === 400, "no time and no bookmark: 400");

console.log(fails ? `${fails} FAILED` : "all passed");
process.exitCode = fails ? 1 : 0;
