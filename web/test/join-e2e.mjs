// End-to-end test of agent sign-up (/api/join) against a deployment, playing both sides:
// the agent (curl-like fetch calls and the remotessd CLI) and the person (Playwright on the approval page).
//   BASE=https://... TEST_KEY=... ADMIN_KEY=... [CHROME=/path/to/chrome] node test/join-e2e.mjs
// Expiry is tested by moving a request's expiry into the past with `wrangler d1 execute` (D1 name in D1_NAME,
// wrangler config in WRANGLER_CONFIG), so the test doesn't wait 15 minutes.
import { chromium } from "playwright";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const BASE = process.env.BASE, TEST_KEY = process.env.TEST_KEY;
const CLI = join(dirname(fileURLToPath(import.meta.url)), "../../cli/remotessd.mjs");
const DO = join(dirname(fileURLToPath(import.meta.url)), "../../do-proto");
const run = Date.now().toString(36);
let pass = 0, fail = 0;
const ok = (c, m, extra = "") => { c ? pass++ : fail++; console.log(`${c ? "PASS" : "FAIL"} ${m}${!c && extra ? "  " + extra : ""}`); };
const post = async (p, b, h = {}) => { const r = await fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(b) }); return { status: r.status, j: await r.json().catch(() => null) }; };
const join_ = (email, agent) => post("/api/join", { email, agent }, { "x-test-key": TEST_KEY });
const poll = (j) => post("/api/join/poll", { join_id: j.join_id, poll_secret: j.poll_secret });
const cli = (args, key, drive, input) => spawnSync("node", [CLI, ...args], { input, encoding: "utf8", env: { ...process.env, REMOTESSD_URL: BASE, REMOTESSD_DRIVE: drive, REMOTESSD_KEY: key, REMOTESSD_CONFIG_DIR: "/tmp/rssd-join-cli-" + run } });

const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
// The person opens the emailed link and picks access. Returns the page's session key.
async function person(link, { code, folder, readOnly, deny, shot } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(link);
  await page.getByTestId("join-approve").waitFor({ timeout: 20000 });
  if (code) ok((await page.getByTestId("join-code").textContent()) === code, "approval page shows the agent's code");
  ok(!page.url().includes("token="), "token removed from the address bar");
  if (shot) await page.screenshot({ path: shot });
  if (folder) { await page.getByText("One folder").click(); await page.getByTestId("join-folder").fill(folder); }
  if (readOnly) await page.getByText("Only read files").click();
  await page.getByRole("button", { name: deny ? "Deny" : "Approve" }).click();
  await page.getByTestId(deny ? "join-denied" : "join-approved").waitFor({ timeout: 20000 });
  if (shot) await page.screenshot({ path: shot.replace(".png", "-done.png") });
  const session = await page.evaluate(() => localStorage.getItem("remotessd_session"));
  await ctx.close();
  return session;
}

// 1. Happy path: whole drive, read-write. CLI write and read of remotessd-hello.txt.
const email = `join-${run}@example.com`;
let r = await join_(email, "Claude Code on test box");
ok(r.status === 200 && /^j_/.test(r.j.join_id) && /^[A-Z]{4}-[A-Z]{4}$/.test(r.j.code) && r.j.expires_in === 900 && r.j.interval === 5 && r.j.testLink, "POST /api/join returns join_id, poll_secret, code, expires_in, interval", JSON.stringify(r));
const j1 = r.j;
r = await poll(j1);
ok(r.status === 200 && r.j.status === "pending", "poll before approval: pending");
ok((await post("/api/join/poll", { join_id: j1.join_id, poll_secret: "wrong" })).status === 404, "poll with a wrong secret: 404");
const shots = process.env.SHOTS;
const sess1 = await person(j1.testLink, { code: j1.code, shot: shots && `${shots}/join-approve.png` });
r = await post("/api/join/open", { token: new URL(j1.testLink).searchParams.get("token") });
ok(r.status === 401, "the emailed link works once");
r = await poll(j1);
ok(r.status === 200 && r.j.status === "approved" && /^rssd_/.test(r.j.key) && r.j.api_url && r.j.drive && r.j.folder === "/" && r.j.read_only === false, "poll after approval: approved with key, drive, api_url", JSON.stringify(r.j));
const got = r.j;
r = await poll(j1);
ok(r.status === 410 && r.j.status === "used", "the key is handed out exactly once");
const hello = `hello from the join test ${run}\n`;
let c = cli(["put", "/remotessd-hello.txt", "-"], got.key, got.drive, hello);
ok(c.status === 0, "CLI write of remotessd-hello.txt with the new key", c.stderr);
c = cli(["cat", "/remotessd-hello.txt"], got.key, got.drive);
ok(c.status === 0 && c.stdout === hello, "CLI read matches byte for byte", JSON.stringify(c.stdout));
const keys = await (await fetch(BASE + "/api/keys", { headers: { authorization: "Bearer " + sess1 } })).json();
const k = (keys.keys || []).find((x) => x.id === got.key_id);
ok(k && k.kind === "agent" && k.name === "Claude Code on test box" && k.active, "the key is an ordinary named agent key in Agent keys");
await fetch(`${BASE}/api/keys/${got.key_id}/revoke`, { method: "POST", headers: { authorization: "Bearer " + sess1 } });
c = cli(["cat", "/remotessd-hello.txt"], got.key, got.drive);
ok(c.status === 5, "revoking the key cuts the agent off (CLI exit 5)", `${c.status} ${c.stderr}`);

// 2. Same person, second agent: one folder, read-only. Existing account, no new drive.
r = await join_(email, "Cursor on desktop");
const j2 = r.j;
await person(j2.testLink, { code: j2.code, folder: "/reports", readOnly: true });
const got2 = (await poll(j2)).j;
ok(got2.status === "approved" && got2.drive === got.drive && got2.folder === "/reports" && got2.read_only === true, "folder + read-only approval gives a scoped key on the same drive", JSON.stringify(got2));
c = cli(["put", "/reports/x.txt", "-"], got2.key, got2.drive, "x");
ok(c.status !== 0, "read-only key can't write");
c = cli(["ls", "/reports"], got2.key, got2.drive);
const outside = cli(["cat", "/remotessd-hello.txt"], got2.key, got2.drive);
ok(outside.status !== 0, "scoped key can't read outside its folder");

// 3. Deny.
r = await join_(`deny-${run}@example.com`, "Some agent");
const j3 = r.j;
await person(j3.testLink, { code: j3.code, deny: true });
r = await poll(j3);
ok(r.status === 200 && r.j.status === "denied" && !r.j.key, "deny: poll says denied, no key");

// 4. Expiry (moved into the past in D1).
r = await join_(`expire-${run}@example.com`, "Late agent");
const j4 = r.j;
execFileSync("npx", ["-y", "wrangler@4", "d1", "execute", process.env.D1_NAME, "--remote", "-c", process.env.WRANGLER_CONFIG,
  "--command", `UPDATE joins SET expires=${Date.now() - 1000} WHERE id='${j4.join_id}'`], { cwd: DO, stdio: "ignore" });
r = await poll(j4);
ok(r.status === 200 && r.j.status === "expired", "expired request: poll says expired", JSON.stringify(r.j));
r = await post("/api/join/open", { token: new URL(j4.testLink).searchParams.get("token") });
ok(r.status === 410, "expired request: the link no longer opens an approval", JSON.stringify(r.j));

// 5. Input checks.
ok((await join_(`x-${run}@example.com`, "Visit https://evil.example now")).status === 400, "agent name with a web address is refused");
ok((await join_("not-an-email", "Agent")).status === 400, "bad email is refused");

// 6. Another account's session can't approve someone else's request.
r = await join_(`other-${run}@example.com`, "Other agent");
const j6 = r.j;
r = await post("/api/join/decide", { join_id: j6.join_id, approve: true }, { authorization: "Bearer " + sess1 });
ok(r.status === 404, "a session of another account can't approve the request");

// 7. Rate limit per email: 5 an hour (this email has 2 so far). The per-network limit (EMAIL_RL, 5 a minute)
// is already used up by the requests above, so wait for it to reset first.
await new Promise((res) => setTimeout(res, 61_000));
const rl = `rate-${run}@example.com`;
const codes = [];
for (let i = 0; i < 6; i++) codes.push((await join_(rl, "Agent")).status);
ok(codes.slice(0, 5).every((s) => s === 200) && codes[5] === 429, "per-email limit: 6th request in an hour is 429", codes.join(","));
const r429 = await join_(rl, "Agent");
ok(r429.j && r429.j.errno === "ERATE" && r429.j.retry_after > 0, "429 carries errno ERATE and retry_after");

// 8. Rate limit per IP: 20 an hour from one address (counting the requests above).
let ipStatus = 0, n = 0;
while (n < 25) { n++; ipStatus = (await join_(`ip-${run}-${n}@example.com`, "Agent")).status; if (ipStatus === 429) break; }
ok(ipStatus === 429, `per-IP limit reached after ${n} more requests from this address`);

await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
