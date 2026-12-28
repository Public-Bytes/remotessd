// Headless browser test of the deployed web app's main flows, at desktop and phone widths, light and dark.
//   APP=https://... TEST_KEY=... SHOTS=/path/to/screens node test/e2e.mjs
// WEB_DIST=dist tests a local build against the deployed API: pages and assets come from it, /api and /d stay live.
// ONLY=<combo name> runs one width/theme; ONLY=versions runs just sign-in and the file-history section on all four;
// ONLY=sort runs just sign-in, the file list's sorting and dates, and account deletion;
// ONLY=delete runs just sign-in and account deletion on all four; ONLY=restore just sign-in and the
// whole-drive restore and its undo (COMBO=<combo name> picks one).
// TEST_KEY is the deployment's secret: with it, /api/auth/request returns the sign-in link instead of
// emailing it, so sign-in runs end to end without an inbox. Every run signs up fresh test accounts, so a
// deployment with Turnstile on needs Cloudflare's always-pass test pair (sitekey 1x00000000000000000000AA
// or ...BB, secret 1x0000000000000000000000000000000AA) and NEW_EMAIL_PER_IP_HOURLY of 0 or above 10.
import { chromium } from "playwright";
import { deflateSync } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { chunks as cdcChunks } from "../../worker/src/cdc.js";

const APP = process.env.APP, TEST_KEY = process.env.TEST_KEY, SHOTS = process.env.SHOTS || "screens";
const ONLY = process.env.ONLY, DIST = process.env.WEB_DIST;
if (!APP || !TEST_KEY) { console.error("set APP and TEST_KEY"); process.exit(2); }
mkdirSync(SHOTS, { recursive: true });

// A small PNG (gradient with the brand amber) so the image preview has something to show.
function png(w, h) {
  const crcT = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
  const crc = (b) => { let c = -1; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = 242 - (y * 200) / h; raw[o + 1] = 177 - (x * 120) / w; raw[o + 2] = 59 + (x * 150) / w; }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const PNG = png(320, 200);
const BIG = Buffer.alloc(9 * 1024 * 1024 + 12345); for (let i = 0; i < BIG.length; i++) BIG[i] = (i * 31 + (i >> 12)) & 255;
const HELLO = "The quick brown fox jumps over the lazy dog.\nremoteSSD web test\n";

const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok: !!ok, extra }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
// Polls a condition in the page from here. page.waitForFunction can't be used: after its first try it polls with
// eval, which the app's Content-Security-Policy (no 'unsafe-eval') refuses, so it fails whenever the condition
// isn't already true. page.evaluate goes through the debugger protocol, which CSP doesn't apply to.
const pollPage = async (p, f, ms = 10000) => {
  for (const end = Date.now() + ms; ;) {
    if (await p.evaluate(f).catch(() => false)) return true;
    if (Date.now() > end) return false;
    await p.waitForTimeout(100);
  }
};
const seatsFocused = () => document.activeElement?.closest("label")?.textContent?.startsWith("Seats");

async function run(combo) {
  const { name, width, height, scheme, mobileShell } = combo;
  const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME, args: ["--no-sandbox"] } : {});
  const ctx = await browser.newContext({
    viewport: { width, height }, colorScheme: scheme, acceptDownloads: true, deviceScaleFactor: width < 500 ? 2 : 1,
    hasTouch: width < 500, isMobile: width < 500,
    userAgent: mobileShell ? "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36 remoteSSD-Mobile/0.1" : undefined,
  });
  if (DIST) {
    const origin = new URL(APP).origin;
    await ctx.route((u) => u.origin === origin && !/^\/(api|d)\//.test(u.pathname), (r) => {
      const f = DIST + new URL(r.request().url()).pathname;
      r.fulfill({ path: existsSync(f) && statSync(f).isFile() ? f : DIST + "/index.html" });
    });
    // The app reloads when /api/version names another build, so it reports the local one.
    await ctx.route(`${origin}/api/version`, (r) => r.fulfill({ contentType: "application/json", body: readFileSync(DIST + "/build.json", "utf8") }));
  }
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  // A big upload first asks to commit and is answered 409 EMISSING with the parts to send, and the browser logs that
  // answer as an error. Only that answer is expected: any other 409 is reported below with its address.
  const conflicts = [];
  page.on("response", (r) => { if (r.status() === 409) conflicts.push(r.json().catch(() => ({})).then((b) => ({ path: new URL(r.url()).pathname, errno: b.errno }))); });
  page.on("console", (m) => m.type() === "error" && !/status of 404|status of 401|status of 503|status of 409/.test(m.text()) && errors.push(m.text()));
  const noErrors = async () => {
    for (const c of await Promise.all(conflicts)) if (c.path !== "/d/-/commit" || c.errno !== "EMISSING") errors.push(`409 ${c.errno} from ${c.path}`);
    check(t("no page errors"), errors.length === 0, errors.slice(0, 3).join(" | "));
  };
  const shot = (s) => page.screenshot({ path: `${SHOTS}/${name}-${s}.png`, fullPage: false });
  const phone = width < 760;
  const nav = async (label) => {
    if (phone) await page.getByRole("button", { name: "Menu" }).click();
    await page.locator(".nav a", { hasText: label }).click();
    await page.getByRole("heading", { level: 1, name: label === "My drive" ? "Files" : label }).waitFor();
    if (phone) await page.waitForTimeout(350); // let the menu slide away before screenshots
  };
  const row = (n) => page.locator(`tr[data-path="${n}"]`);
  const act = async (path, item) => {
    await row(path).getByRole("button", { name: /^Actions for/ }).click();
    await page.getByRole("menuitem", { name: item }).click();
  };
  const t = (s) => `[${name}] ${s}`;
  try { await flow(); } catch (e) { await shot("zz-failure").catch(() => {}); await browser.close(); throw e; }
  async function flow() {
  const email = `webapp-${name}-${Date.now().toString(36)}@example.com`;

  // ---- sign in: email -> check inbox -> link lands signed in
  let testCode = null, captcha = null, failNext = null;
  await page.route("**/api/auth/request", async (route) => {
    captcha = (route.request().postDataJSON() || {}).captcha || null;
    if (failNext) { const f = failNext; failNext = null; return route.fulfill(f); }
    const r = await route.fetch({ headers: { ...route.request().headers(), "x-test-key": TEST_KEY } });
    const body = await r.json(); testCode = body.testCode;
    await route.fulfill({ response: r, json: body.ok ? { ok: body.ok, expiresIn: body.expiresIn, challenge: body.challenge } : body });
  });
  const cfg = await (await fetch(APP + "/api/config")).json();
  await page.goto(APP + "/");
  await page.getByLabel("Email").waitFor();
  const dark = await page.evaluate(() => document.documentElement.dataset.theme);
  check(t("theme follows system"), dark === (scheme === "dark" ? "dark" : "light"), dark);
  if (cfg.turnstileSiteKey) {
    // Turnstile: the widget loads (in an iframe from challenges.cloudflare.com) and its token goes with the request.
    const loaded = await page.locator('[data-testid="turnstile"] iframe, [data-testid="turnstile"] input[name="cf-turnstile-response"]').first()
      .waitFor({ state: "attached", timeout: 15000 }).then(() => true, () => false);
    check(t("Turnstile widget loads on the sign-in page"), loaded);
  }
  await shot("01-signin");
  await page.getByLabel("Email").fill(email);
  // What people see when the service can't send email (Email Sending quota): the server's plain message.
  failNext = { status: 503, headers: { "retry-after": "3600" }, json: { errno: "EUNAVAIL", error: "We can't send sign-in emails right now; please try again later.", retry_after: 3600 } };
  await page.getByRole("button", { name: /Email me/ }).click();
  const quotaMsg = await page.getByRole("alert").filter({ hasText: "We can't send sign-in emails right now" }).waitFor({ timeout: 10000 }).then(() => true, () => false);
  check(t("email quota refusal shows a plain message"), quotaMsg);
  await page.getByRole("button", { name: /Email me/ }).click();
  await page.getByTestId("check-inbox").waitFor();
  check(t("check-your-inbox screen"), true);
  if (cfg.turnstileSiteKey) check(t("sign-in request carries the Turnstile token"), typeof captcha === "string" && captcha.length > 10, String(captcha).slice(0, 24));
  await shot("02-check-inbox");
  check(t("six-digit code issued"), /^[0-9]{6}$/.test(testCode));
  await page.getByLabel("Sign-in code").fill(testCode);
  // Six digits submit by themselves.
  await page.getByRole("heading", { level: 1, name: "Files" }).waitFor();
  check(t("link lands signed in on Files"), new URL(page.url()).pathname === "/files");
  await page.getByTestId("get-started").waitFor();
  {
    const gs = page.getByTestId("get-started");
    const hrefs = await gs.locator("a").evaluateAll((as) => as.map((a) => a.getAttribute("href")));
    check(t("empty drive shows Get started with mount, agent and upload steps"), hrefs.includes("/connect?tab=mount") && hrefs.includes("/connect?tab=mcp")
      && hrefs.includes("/keys") && await gs.getByRole("button", { name: "Upload" }).isVisible() && !(await page.getByText("This folder is empty").count()), hrefs.join(" "));
  }
  await page.locator(".pill", { hasText: "Live" }).waitFor({ timeout: 15000 });
  check(t("change feed connected"), true);
  await shot("03-files-empty");
  const token = await page.evaluate(() => localStorage.getItem("remotessd_session"));
  const H = { authorization: "Bearer " + token, "x-client": "e2e-other" };

  // ---- account deletion: an old sign-in asks for a confirmation link, which signs in again and opens the
  // dialog; typing the email deletes the account and lands on sign-in. The old sign-in is simulated by
  // shortening the freshness window (x-test-fresh-ms, honoured only with TEST_KEY).
  const deleteFlow = async () => {
    const S = await page.evaluate(() => localStorage.getItem("remotessd_session"));
    let delLink = null;
    await page.route("**/api/account", (r) => r.request().method() === "DELETE"
      ? r.continue({ headers: { ...r.request().headers(), "x-test-key": TEST_KEY, "x-test-fresh-ms": "1" } }) : r.continue());
    await page.route("**/api/account/delete-link", async (route) => {
      const r = await route.fetch({ headers: { ...route.request().headers(), "x-test-key": TEST_KEY } });
      const body = await r.json(); delLink = body.testLink;
      await route.fulfill({ response: r, json: { ok: body.ok, expiresIn: body.expiresIn, challenge: body.challenge } });
    });
    await nav("Account");
    await page.getByRole("button", { name: "Delete account…" }).scrollIntoViewIfNeeded();
    await shot("18-account-delete-zone");
    await page.getByRole("button", { name: "Delete account…" }).click();
    const box = page.getByTestId("delete-confirm");
    await box.fill("not-" + email);
    const btn = page.locator(".modal").getByRole("button", { name: "Delete account" });
    check(t("delete stays off until the email is typed"), await btn.isDisabled());
    await box.fill(email.toUpperCase());
    check(t("typing the email turns delete on"), await btn.isEnabled());
    await shot("19-delete-dialog");
    await btn.click();
    await page.getByRole("heading", { name: "Confirm it's you" }).waitFor();
    check(t("an old sign-in asks for a confirmation link"), true);
    const i403 = errors.findIndex((e) => /status of 403/.test(e)); // the expected ESTALE answer
    if (i403 >= 0) errors.splice(i403, 1);
    await page.getByRole("button", { name: "Email me a link" }).click();
    await page.getByTestId("delete-link-sent").waitFor();
    check(t("confirmation link sent"), !!delLink && new URL(delLink).searchParams.get("then") === "delete", delLink ? "" : "no link");
    await shot("20-delete-link-sent");
    check(t("still signed in before confirming"), (await ctx.request.get(`${APP}/api/me`, { headers: { authorization: "Bearer " + S } })).status() === 200);
    await page.unroute("**/api/account");
    await page.goto(delLink);
    await page.getByRole("heading", { name: "Delete your account?" }).waitFor();
    check(t("the link signs in and opens the delete dialog"), new URL(page.url()).pathname === "/account");
    await page.getByTestId("delete-confirm").fill(email);
    await shot("21-delete-confirm");
    await page.locator(".modal").getByRole("button", { name: "Delete account" }).click();
    await page.getByTestId("account-deleted").waitFor();
    check(t("deleting lands on sign-in with a notice"), new URL(page.url()).pathname === "/signin");
    await shot("22-account-deleted");
    const me = await ctx.request.get(`${APP}/api/me`, { headers: { authorization: "Bearer " + S } });
    check(t("the deleted account's sessions stop working"), me.status() >= 401, String(me.status()));
    await page.unroute("**/api/account/delete-link");
  };
  // ---- whole-drive restore to a point in time (Account), then undo it
  if (ONLY === "restore") {
    const exists = async (p) => (await ctx.request.get(`${APP}/d/-/stat?path=${p}`, { headers: H })).ok();
    const a = await (await ctx.request.post(`${APP}/d/-/write?path=/restore/a.txt`, { headers: H, data: "before" })).json();
    const T = Math.floor((a.mtime + 1500) / 1000) * 1000; // whole seconds, as the time field takes them
    await page.waitForTimeout(Math.max(0, T + 1500 - Date.now()));
    await ctx.request.post(`${APP}/d/-/write?path=/restore/b.txt`, { headers: H, data: "after" });
    await nav("Account");
    const box = page.getByTestId("restore-drive");
    await box.scrollIntoViewIfNeeded();
    const local = await page.evaluate((ms) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 19), T);
    await page.getByTestId("restore-time").fill(local);
    await shot("30-restore-control");
    await page.getByTestId("restore-open").click();
    await page.getByRole("heading", { name: "Restore the whole drive?" }).waitFor();
    await shot("31-restore-confirm");
    await page.getByTestId("restore-confirm").click();
    await page.getByTestId("restore-done").waitFor({ timeout: 20000 });
    await page.waitForTimeout(1500);
    await box.scrollIntoViewIfNeeded();
    await shot("32-restore-done");
    check(t("restore keeps what was saved by then and drops what came after"), await exists("/restore/a.txt") && !(await exists("/restore/b.txt")));
    await page.getByTestId("restore-undo").click();
    await page.getByTestId("restore-undone").waitFor({ timeout: 20000 });
    await page.waitForTimeout(1500);
    await shot("33-restore-undone");
    check(t("undo restore brings the later file back"), await exists("/restore/b.txt"));
    await noErrors();
    await browser.close();
    return;
  }
  // ---- the file list sorts by name, size and date both ways, shows the date, and remembers the choice
  const sortFlow = async () => {
    const day = (y, m, d) => new Date(y, m - 1, d, 14, 5).getTime();
    const post = async (op, q, data) => { const r = await ctx.request.post(`${APP}/d/-/${op}?${new URLSearchParams(q)}`, { headers: H, data }); if (!r.ok()) throw new Error(`${op} ${r.status()} ${await r.text()}`); };
    const long = "a-long-file-name-that-has-to-be-cut-off-in-a-narrow-window-2026-final.txt";
    await post("mkdir", { path: "/sorting" });
    await post("mkdir", { path: "/sorting/adir", mtime: day(2025, 5, 1) });
    await post("mkdir", { path: "/sorting/zdir", mtime: day(2025, 6, 1) });
    for (const [n, size, m] of [[long, 300, day(2023, 3, 9)], ["b.txt", 100, day(2025, 11, 2)], ["c.txt", 200, day(2024, 7, 4)]]) await post("write", { path: "/sorting/" + n, mtime: m }, "x".repeat(size));
    await page.goto(APP + "/files/sorting");
    await row("/sorting/c.txt").waitFor();
    const order = () => page.locator("tr[data-path]").evaluateAll((rs) => rs.map((r) => r.dataset.path.split("/").pop()[0]).join(""));
    const btn = (n) => page.locator("th").getByRole("button", { name: new RegExp("^" + n) });
    const is = async (label, want, sorted) => { const got = await order(), b = await btn(sorted[0]).textContent();
      check(t(`sort ${label}`), got === want && b.includes(sorted[1]), `${got} "${b}"`); };
    await is("starts by name, A to Z", "azabc", ["Name", "A to Z"]);
    await btn("Name").click(); await is("by name, Z to A", "zacba", ["Name", "Z to A"]);
    await btn("Size").click(); await is("by size, largest first", "azacb", ["Size", "largest first"]);
    await btn("Size").click(); await is("by size, smallest first", "azbca", ["Size", "smallest first"]);
    await btn("Modified").click(); await is("by date, newest first", "zabca", ["Modified", "newest first"]);
    await shot("16-sort-newest");
    await btn("Modified").focus(); await page.keyboard.press("Enter"); await is("by date, oldest first, from the keyboard", "azacb", ["Modified", "oldest first"]);
    check(t("the list says how it is sorted once"), await page.locator("th .sr", { hasText: "sorted" }).filter({ visible: true }).count() === 1);
    await shot("17-sort-oldest");
    const date = row("/sorting/c.txt").getByText(/2024/).filter({ visible: true });
    check(t("date and time are visible"), await date.count() === 1 && /Jul 4, 2024.*2:05/.test(await date.textContent()), await date.first().textContent());
    const fit = await page.evaluate(() => { const c = document.querySelector(".card.flush"), n = document.querySelector("tr[data-path] .name span");
      return { page: document.documentElement.scrollWidth - innerWidth, card: c.scrollWidth - c.clientWidth, name: n.parentElement.clientWidth }; });
    check(t("the list fits its width"), fit.page <= 0 && fit.card <= 0 && fit.name >= 120, JSON.stringify(fit));
    await page.reload(); await row("/sorting/c.txt").waitFor(); await is("is kept after a reload", "azacb", ["Modified", "oldest first"]);
    await row("/sorting/c.txt").locator(".name").click();
    await page.getByTestId("preview-text").waitFor();
    await page.keyboard.press("ArrowRight");
    check(t("preview steps in the sorted order"), await page.locator(".modal h2", { hasText: "b.txt" }).waitFor({ timeout: 5000 }).then(() => true, () => false));
    await page.getByRole("button", { name: "Close" }).click();
    await btn("Modified").click();
    await post("write", { path: "/sorting/d.txt" }, "new");
    await row("/sorting/d.txt").waitFor({ timeout: 10000 });
    await is("puts a live update in its place", "zadbca", ["Modified", "newest first"]);
    await page.locator(".crumbs button", { hasText: "My drive" }).click();
    await row("/sorting").waitFor();
    check(t("sort is kept in another folder"), /newest first/.test(await btn("Modified").textContent()));
    await btn("Name").click();
    await post("rmtree", { path: "/sorting" }).catch(() => {});
  };
  if (ONLY === "sort") {
    await sortFlow();
    await deleteFlow();
    await noErrors();
    await browser.close();
    return;
  }
  if (ONLY === "delete") {
    await deleteFlow();
    await noErrors();
    await browser.close();
    return;
  }

  // ---- file history: two saves -> both listed, preview the old one, restore it; delete -> recently deleted -> undelete
  {
    const V1 = "first draft\n", V2 = "second draft, rewritten\n", F = "/history/plan.md";
    const readF = async () => { const r = await ctx.request.get(`${APP}/d/-/read?path=${F}`, { headers: H }); return r.ok() ? await r.text() : null; };
    await ctx.request.post(`${APP}/d/-/mkdir?path=/history`, { headers: H });
    await ctx.request.post(`${APP}/d/-/write?path=${F}`, { headers: H, data: V1 });
    await ctx.request.post(`${APP}/d/-/write?path=${F}`, { headers: H, data: V2 });
    await row("/history").locator(".name").click();
    await row(F).waitFor();
    await act(F, "Versions");
    const vrows = page.locator(".modal .vrow");
    await vrows.nth(1).waitFor();
    const listed = await vrows.evaluateAll((els) => els.map((e) => e.getAttribute("data-version")));
    check(t("versions: both saves listed"), listed.length >= 2 && (await vrows.first().textContent()).includes("Current"), listed.join(","));
    await page.locator('.modal .vrow[data-version="1"]').click();
    await page.getByTestId("preview-text").filter({ hasText: "first draft" }).waitFor();
    check(t("versions: preview old version"), (await page.getByTestId("preview-text").textContent()) === V1);
    await shot("15-versions");
    await page.locator(".modal").getByRole("button", { name: "Restore" }).click();
    await page.locator('.modal .vrow[aria-current="true"]', { hasText: "Current" }).filter({ hasText: "Restored" }).waitFor();
    check(t("versions: restore brings old content back as a new version"), (await readF()) === V1 && (await vrows.count()) >= 3);
    await shot("16-versions-restored");
    await page.getByRole("button", { name: "Close" }).click();

    await act(F, "Delete");
    await page.locator(".modal").getByRole("button", { name: "Delete" }).click();
    await row(F).waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Recently deleted" }).click();
    const drow = page.locator(`.modal [data-deleted="${F}"]`);
    await drow.waitFor();
    check(t("recently deleted lists the file"), true);
    await shot("17-recently-deleted");
    await drow.getByRole("button", { name: "Undelete" }).click();
    await drow.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Close" }).click();
    await row(F).waitFor();
    check(t("undelete brings the file back"), (await readF()) === V1);
    const swv = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(t("versions: no horizontal scroll"), swv <= 0, `overflow ${swv}px`);

    await page.locator(".crumbs button", { hasText: "My drive" }).click();
    await ctx.request.post(`${APP}/d/-/rm?path=${F}`, { headers: H });
    await ctx.request.post(`${APP}/d/-/rmdir?path=/history`, { headers: H });
    await row("/history").waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Recently deleted" }).click();
    const gone = page.locator(`.modal [data-deleted="${F}"]`);
    await gone.waitFor();
    await gone.getByRole("button", { name: "Delete forever" }).click(); // the first click asks, the second deletes
    await gone.getByRole("button", { name: "Confirm delete forever" }).click();
    await gone.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Close" }).click();
    // Reopened, the dialog shows "Loading…" first and then asks the server again, so this waits for the answer.
    await page.getByRole("button", { name: "Recently deleted" }).click();
    const none = await page.locator(".modal").getByText("Nothing deleted here lately.").waitFor({ timeout: 10000 }).then(() => true, () => false);
    check(t("recently deleted: a file deleted forever is not listed again"), none && (await gone.count()) === 0);
    const left = await (await ctx.request.get(`${APP}/d/-/deleted?path=/`, { headers: H })).json();
    const vers = await ctx.request.get(`${APP}/d/-/versions?path=${F}`, { headers: H });
    const back = await ctx.request.post(`${APP}/d/-/undelete?path=${F}`, { headers: H });
    check(t("delete forever removes the file's history from the server"), Array.isArray(left.files) && left.files.length === 0 && vers.status() === 404 && back.status() === 404,
      `deleted list ${left.files?.length}, versions ${vers.status()}, undelete ${back.status()}`);
    await page.getByRole("button", { name: "Close" }).click();
    if (ONLY === "versions") {
      await noErrors();
      await browser.close(); return;
    }
  }

  // ---- upload: small text, an image, and a 9 MB file that goes up as content-defined chunks
  await page.getByTestId("file-input").setInputFiles([
    { name: "hello.txt", mimeType: "text/plain", buffer: Buffer.from(HELLO) },
    { name: "picture.png", mimeType: "image/png", buffer: PNG },
    { name: "big.bin", mimeType: "application/octet-stream", buffer: BIG },
  ]);
  await row("/big.bin").waitFor({ timeout: 90000 });
  await row("/hello.txt").waitFor(); await row("/picture.png").waitFor();
  const st = await (await ctx.request.get(`${APP}/d/-/stat?path=/big.bin`, { headers: H })).json();
  // The content decides where a big file is cut, so the expected parts come from the same cutter the server uses.
  const parts = cdcChunks(BIG).length;
  const bigBack = await ctx.request.get(`${APP}/d/-/read?path=/big.bin`, { headers: H });
  check(t("upload in parts (9 MB, cut by content)"), parts > 1 && st.size === BIG.length && st.chunks?.length === parts, `size ${st.size}, chunks ${st.chunks?.length} of ${parts}`);
  check(t("the 9 MB file reads back byte for byte"), bigBack.ok() && Buffer.compare(await bigBack.body(), BIG) === 0);
  await page.waitForTimeout(400);
  await shot("04-files-uploaded");

  // ---- new folder and browse
  await page.getByRole("button", { name: /New folder/ }).first().click();
  await page.getByLabel("Folder name").fill("docs");
  await page.getByRole("button", { name: "Create" }).click();
  await row("/docs").waitFor();
  await row("/docs").locator(".name").click();
  await page.waitForURL("**/files/docs");
  await page.getByText("This folder is empty").waitFor();
  check(t("empty subfolder keeps the plain empty message"), !(await page.getByTestId("get-started").count()));
  await page.getByTestId("file-input").setInputFiles([{ name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("# Notes\n\nplan for the launch\n") }]);
  await row("/docs/notes.md").waitFor();
  check(t("new folder, open it, upload inside"), true);
  await page.locator(".crumbs button", { hasText: "My drive" }).click();
  await row("/docs").waitFor();

  // ---- preview text and image
  await row("/hello.txt").locator(".name").click();
  const txt = await page.getByTestId("preview-text").textContent();
  check(t("preview text"), txt === HELLO);
  await page.getByRole("button", { name: "Close" }).click();
  await row("/picture.png").locator(".name").click();
  await page.locator("img.preview-img").waitFor();
  const nat = await page.locator("img.preview-img").evaluate((i) => i.naturalWidth);
  check(t("preview image"), nat === 320, `naturalWidth ${nat}`);
  await shot("05-preview-image");

  // ---- download (browser: a file download; inside a shell: the link opens outside the app)
  if (mobileShell) {
    // The shell's system-browser hook is stubbed here to record what the app asks it to open.
    await page.evaluate(() => { window.__opened = []; window.remoteSSDShell = { openExternal: (u) => window.__opened.push(u) }; });
    await page.getByRole("button", { name: "Download" }).click();
    for (let i = 0; i < 50 && !(await page.evaluate(() => window.__opened.length)); i++) await page.waitForTimeout(100);
    const u = await page.evaluate(() => window.__opened[0]);
    check(t("shell download opens a ticket link outside the app, with no key in it"), u.includes("/d/-/read?") && u.includes("dl=1") && /[?&]ticket=/.test(u) && !/[?&]key=/.test(u), u.replace(/(key|ticket)=[^&]+/g, "$1=…"));
    const r = await ctx.request.get(u);
    check(t("download link bytes"), Buffer.compare(await r.body(), PNG) === 0 && /attachment/.test(r.headers()["content-disposition"] || ""));
    // docs/api.md, POST /api/links: the ticket reads its one file as often as needed for 5 minutes, and nothing else.
    const part = await ctx.request.get(u, { headers: { range: "bytes=100-" } });
    check(t("download link can resume a download"), part.status() === 206 && Buffer.compare(await part.body(), PNG.subarray(100)) === 0, String(part.status()));
    const other = new URL(u); other.searchParams.set("path", "/hello.txt");
    const asKey = await ctx.request.get(`${APP}/d/-/read?path=/picture.png`, { headers: { authorization: "Bearer " + other.searchParams.get("ticket") } });
    const refused = await ctx.request.get(other.href);
    check(t("download link is refused for another file and as a key"), refused.status() === 403 && asKey.status() === 401, `other file ${refused.status()}, as key ${asKey.status()}`);
  } else {
    const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download" }).click()]);
    const bytes = readFileSync(await dl.path());
    check(t("download"), dl.suggestedFilename() === "picture.png" && Buffer.compare(bytes, PNG) === 0, dl.suggestedFilename());
  }
  await page.getByRole("button", { name: "Close" }).click();

  // ---- rename, move
  await act("/hello.txt", "Rename");
  await page.getByLabel("New name").fill("greeting.txt");
  await page.getByRole("button", { name: "Rename" }).click();
  await row("/greeting.txt").waitFor();
  check(t("rename"), (await row("/hello.txt").count()) === 0);
  await act("/greeting.txt", "Move");
  await page.locator(".modal .keyrow", { hasText: "docs" }).click();
  await page.getByRole("button", { name: "Move here" }).click();
  await row("/greeting.txt").waitFor({ state: "detached" });
  const mv = await ctx.request.get(`${APP}/d/-/stat?path=/docs/greeting.txt`, { headers: H });
  check(t("move into folder"), mv.ok());

  // ---- live: a change made elsewhere (another client) shows up without a refresh
  const t0 = Date.now();
  await ctx.request.post(`${APP}/d/-/write?path=/from-agent.md`, { headers: H, data: "written by an agent\n" });
  await row("/from-agent.md").waitFor({ timeout: 10000 });
  check(t("live update from another client"), true, `${Date.now() - t0} ms`);

  await sortFlow();

  // ---- search: by name and by content
  await page.getByRole("searchbox", { name: "Search" }).fill("greeting");
  await page.getByText(/results? for “greeting”/).waitFor();
  check(t("search by name"), await page.locator(".keyrow", { hasText: "/docs/greeting.txt" }).count() > 0);
  await page.getByRole("searchbox", { name: "Search" }).fill("brown fox");
  await page.getByText(/results? for “brown fox”/).waitFor();
  const contentHit = page.locator(".keyrow", { hasText: "/docs/greeting.txt" });
  check(t("search by content"), (await contentHit.count()) > 0 && /quick brown fox/.test(await contentHit.first().textContent()));
  await shot("06-search");
  await page.getByRole("button", { name: "Clear" }).click();

  // ---- delete a file, then a folder with contents
  await act("/big.bin", "Delete");
  await page.locator(".modal").getByRole("button", { name: "Delete" }).click();
  await row("/big.bin").waitFor({ state: "detached" });
  await act("/docs", "Delete");
  await page.locator(".modal").getByRole("button", { name: "Delete" }).click();
  await row("/docs").waitFor({ state: "detached", timeout: 20000 });
  const gone = await ctx.request.get(`${APP}/d/-/stat?path=/docs`, { headers: H });
  check(t("delete file and folder"), gone.status() === 404);
  await shot("07-files-after");

  // ---- server-side clone from the Files toolbar
  const REPO = process.env.CLONE_REPO || "https://github.com/octocat/Hello-World";
  const repoName = REPO.replace(/\/+$/, "").split("/").pop().replace(/\.git$/, "");
  await page.getByRole("button", { name: "Clone a repository" }).click();
  await page.getByLabel("Repository address").fill(REPO);
  await shot("07b-clone-dialog");
  await page.locator(".modal").getByRole("button", { name: "Clone", exact: true }).click();
  await row(`/${repoName}`).waitFor({ timeout: 60000 });
  await page.locator(".modal").waitFor({ state: "detached" });
  const head = await ctx.request.get(`${APP}/d/-/read?path=/${repoName}/.git/HEAD`, { headers: H });
  check(t("clone a repository from the web"), head.status() === 200 && /^ref: refs\/heads\//.test(await head.text()));
  await shot("07c-cloned");

  // ---- no sideways scrolling at this width
  const sw = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(t("no horizontal scroll"), sw <= 0, `overflow ${sw}px`);

  // ---- agent keys: create (folder, read-only, expiry), shown once with copy, then turn off
  await ctx.request.post(`${APP}/d/-/mkdir?path=/reports`, { headers: H });
  await nav("Agent keys");
  await page.getByRole("button", { name: "New key" }).click();
  await page.getByLabel("Name").fill("report bot");
  await page.getByLabel(/^One folder/).check();
  await page.getByTestId("key-picker").getByRole("button", { name: "reports" }).click();
  check(t("the new key's folder is picked from a list"), (await page.getByTestId("key-picker").locator(".where code").textContent()) === "/reports");
  await page.getByLabel(/Read-only/).check();
  await page.getByLabel("Expires").selectOption("300");
  await page.getByRole("button", { name: "Create key" }).click();
  const key = (await page.getByTestId("new-key").textContent()).trim();
  check(t("key created and shown"), /^rssd_[0-9a-f]{20}_/.test(key));
  await shot("08-key-created");
  await page.getByRole("button", { name: "Done" }).click();
  await page.locator('[data-key-name="report bot"]').waitFor();
  const KH = { authorization: "Bearer " + key };
  await ctx.request.post(`${APP}/d/-/write?path=/reports/q3.md`, { headers: H, data: "q3\n" });
  const r1 = await ctx.request.get(`${APP}/d/-/read?path=/reports/q3.md`, { headers: KH });
  const w1 = await ctx.request.post(`${APP}/d/-/write?path=/reports/x.md`, { headers: KH, data: "no" });
  const o1 = await ctx.request.get(`${APP}/d/-/read?path=/from-agent.md`, { headers: KH });
  check(t("key limits: read in folder ok, write and outside refused"), r1.status() === 200 && w1.status() === 403 && o1.status() === 403, `${r1.status()} ${w1.status()} ${o1.status()}`);
  await shot("09-keys");
  await page.locator('[data-key-name="report bot"]').getByRole("button", { name: "Turn off" }).click();
  await page.locator(".modal").getByRole("button", { name: "Turn off" }).click();
  await page.getByText(/Turned off and expired/).waitFor();
  const r2 = await ctx.request.get(`${APP}/d/-/read?path=/reports/q3.md`, { headers: KH });
  check(t("turned-off key refused"), r2.status() === 401, String(r2.status()));

  // ---- usage
  await nav("Usage");
  await page.getByRole("progressbar").first().waitFor();
  const usageText = await page.locator("div.page").textContent();
  check(t("usage shows operations and storage against the plan"), /Operations in/.test(usageText) && /of 1,000,000/.test(usageText) && /Storage/.test(usageText));
  await shot("10-usage");

  // ---- billing. Without Stripe secrets: plan shown, buying "not available", checkout answers 503.
  // With Stripe (test mode, e.g. staging): checkout answers with a Stripe Checkout page.
  const billingOn = (await (await ctx.request.get(`${APP}/api/config`)).json()).billing;
  await nav("Billing");
  if (!billingOn) await page.getByTestId("billing-unavailable").waitFor();
  await page.getByText("Current plan").waitFor();
  const billText = await page.locator("div.page").textContent();
  const co = await ctx.request.post(`${APP}/api/billing/checkout`, { headers: { authorization: "Bearer " + token }, data: { plan: "personal", seats: 1 } });
  const coOk = billingOn ? co.status() === 200 && /^https:\/\/checkout\.stripe\.com\//.test((await co.json()).url || "") : co.status() === 503;
  check(t(`billing shows plan from GET /api/billing; checkout ${billingOn ? "opens Stripe Checkout" : "unavailable (503) without Stripe"}`), /Current plan/.test(billText) && /Free/.test(billText) && coOk, `checkout ${co.status()}`);
  await shot("11-billing");
  // ---- billing routes missing (404) -> the same clear "not available" state
  await page.route("**/api/billing", (r) => r.fulfill({ status: 404, json: { errno: "ENOENT", error: "no such API" } }));
  await nav("Usage"); await nav("Billing");
  await page.getByTestId("billing-unavailable").waitFor();
  check(t("billing 404 shows 'not available'"), (await page.getByRole("button", { name: /Upgrade to/ }).first().isDisabled()));
  await shot("11b-billing-404");
  await page.unroute("**/api/billing");
  // ---- ?plan= from the website: Team points at the seats field; Personal goes straight to checkout
  await page.goto(APP + "/?plan=team");
  await page.getByRole("heading", { level: 1, name: "Billing" }).waitFor();
  if (billingOn) {
    await page.getByText("Current plan").waitFor();
    const focused = await pollPage(page, seatsFocused);
    check(t("?plan=team opens Billing with seats focused"), focused);
    await shot("11c-billing-plan-team");
    await page.goto(APP + "/?plan=personal");
    if (mobileShell) {
      await page.getByText("Current plan").waitFor();
      check(t("?plan=personal in a shell points at Personal"), await page.locator("#plan-personal.want").isVisible());
    } else await page.waitForURL(/^https:\/\/checkout\.stripe\.com\//, { timeout: 20000 }).then(() => check(t("?plan=personal starts Stripe Checkout"), true),
      () => check(t("?plan=personal starts Stripe Checkout"), false, page.url()));
    await page.goto(APP + "/files");
    await page.getByRole("heading", { level: 1, name: "Files" }).waitFor();
  } else check(t("?plan=team opens Billing"), new URL(page.url()).pathname === "/billing");

  // ---- connect
  await nav("Connect");
  const drv = token.split("_")[1];
  const mountText = await page.locator("div.page").textContent();
  check(t("connect mount tab gives the CLI flow and the Mac app"), /npm install -g remotessd/.test(mountText) && /remotessd mount --enable/.test(mountText)
    && /remotessd\.com\/download/.test(await page.locator("div.page").innerHTML()) && !/not released/.test(mountText));
  await shot("12-connect");
  await page.getByRole("tab", { name: "CLI" }).click();
  check(t("connect snippets include the drive"), (await page.locator("div.page").textContent()).includes(drv));
  await page.getByRole("tab", { name: "Python" }).click();
  const py = await page.locator("div.page").textContent();
  check(t("connect python reads the key from REMOTESSD_KEY"), /export REMOTESSD_KEY=/.test(py) && /d = Drive\(\)/.test(py) && !/key="/.test(py));
  await page.getByRole("tab", { name: "MCP" }).click();
  await shot("13-connect-mcp");
  await page.goto(APP + "/connect?tab=mcp");
  await page.getByRole("tab", { name: "MCP", selected: true }).waitFor();
  check(t("?tab=mcp opens the MCP tab"), true);

  // ---- auto-reload when the API reports a new build
  await page.route("**/api/version", (r) => r.fulfill({ json: { build: "newer-build", apiVersion: 1 } }));
  const reloaded = page.waitForEvent("load", { timeout: 10000 }).then(() => true, () => false);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  check(t("auto-reload on new build"), await reloaded);
  await page.unroute("**/api/version");

  // ---- account: sign out
  await nav("Account");
  await shot("14-account");
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByLabel("Email").waitFor();
  const after = await ctx.request.get(`${APP}/api/me`, { headers: { authorization: "Bearer " + token } });
  check(t("sign out ends the session"), after.status() === 401);

  // ---- sign in again from the website's ?plan=team link; the emailed link opens in a new tab and lands on
  // Billing with that plan picked. Then delete the account.
  testCode = null;
  await page.goto(APP + "/?plan=team");
  check(t("?plan is taken off the address"), !new URL(page.url()).search.includes("plan="));
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: /Email me/ }).click();
  await page.getByTestId("check-inbox").waitFor();
  await page.getByLabel("Sign-in code").fill(testCode);
  // Six digits submit by themselves.
  await page.getByRole("heading", { level: 1, name: "Billing" }).waitFor({ timeout: 15000 }).catch(() => {});
  check(t("?plan=team survives the email code and lands on Billing"), new URL(page.url()).pathname === "/billing", page.url());
  if (billingOn) {
    const focused = await pollPage(page, seatsFocused);
    check(t("…with the Team seats field focused"), focused);
  }
  await page.screenshot({ path: `${SHOTS}/${name}-15-signin-plan-team.png` });

  await page.goto(APP + "/files");
  await page.getByRole("heading", { level: 1, name: "Files" }).waitFor();
  await deleteFlow();

  await noErrors();
  await browser.close();
  }
}

const COMBOS = [
  { name: "desktop-light", width: 1366, height: 860, scheme: "light" },
  { name: "desktop-dark", width: 1366, height: 860, scheme: "dark" },
  { name: "phone-light", width: 390, height: 844, scheme: "light" },
  { name: "phone-dark", width: 390, height: 844, scheme: "dark", mobileShell: true },
];
for (const c of COMBOS) {
  if (ONLY && !["versions", "delete", "restore", "sort"].includes(ONLY) && c.name !== ONLY) continue;
  if (process.env.COMBO && c.name !== process.env.COMBO) continue;
  try { await run(c); } catch (e) { check(`[${c.name}] flow finished`, false, String(e.message || e).split("\n")[0]); }
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
