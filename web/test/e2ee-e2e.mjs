// Headless browser test of end-to-end encrypted drives in the web app, with a CLI device to check that the
// browser and the CLI read each other's files.
//   APP=https://... TEST_KEY=... [WEB_DIST=dist] [SHOTS=dir] [CHROME=/path/to/chrome] node test/e2ee-e2e.mjs
// Browser A turns encryption on (no passkey: its key is kept under a browser key that can't be exported) and
// uploads files. Browser B has a virtual passkey with the PRF extension, asks for access and is approved
// by A. A searches, then removes B, which re-keys the drive in A's tab; B's sign-in stops working, and A and
// the CLI still read everything. That flow uses end-to-end mode. Last, a drive where remoteSSD holds a copy
// of the key (the default) works in a browser that has no key of its own.
import { chromium } from "playwright";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const APP = process.env.APP, TEST_KEY = process.env.TEST_KEY, DIST = process.env.WEB_DIST, SHOTS = process.env.SHOTS;
if (!APP || !TEST_KEY) { console.error("set APP and TEST_KEY"); process.exit(2); }
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cli", "remotessd.mjs");

let failed = 0;
const ok = (c, name) => { if (!c) failed++; console.log(`${c ? "PASS" : "FAIL"} ${name}`); };
const j = async (m, p, a, b, x = {}) => (await fetch(APP + p, { method: m, headers: { "content-type": "application/json", ...(a ? { authorization: `Bearer ${a}` } : {}), ...x }, body: b ? JSON.stringify(b) : undefined })).json();
const signIn = async (email) => {
  // captcha: Cloudflare's documented Turnstile test token, for a deployment whose Turnstile secret is a test secret.
  const r = await j("POST", "/api/auth/request", null, { email, captcha: "XXXX.DUMMY.TOKEN.XXXX" }, { "x-test-key": TEST_KEY });
  return j("POST", "/api/auth/verify", null, { token: new URL(r.testLink).searchParams.get("token") }, { "x-test-key": TEST_KEY });
};
const poll = async (f, ms = 20000) => { for (const end = Date.now() + ms; ;) { if (await f().catch(() => false)) return true; if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 200)); } };

const email = `e2ee-web-${Date.now()}@example.com`;
const sA = await signIn(email), sB = await signIn(email);
const HELLO = "The quick brown fox jumps over the lazy dog.\nremoteSSD encrypted web test\n";
const BIG = Buffer.alloc(3 * 1024 * 1024 + 4321); for (let i = 0; i < BIG.length; i++) BIG[i] = (i * 131 + (i >> 9)) & 255;

const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME, args: ["--no-sandbox"] } : {});
async function open(s, passkey) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  if (DIST) {
    const origin = new URL(APP).origin;
    await ctx.route((u) => u.origin === origin && !/^\/(api|d)\//.test(u.pathname), (r) => {
      const f = DIST + new URL(r.request().url()).pathname;
      r.fulfill({ path: existsSync(f) && statSync(f).isFile() ? f : DIST + "/index.html" });
    });
  }
  await ctx.addInitScript(([t, e]) => { localStorage.setItem("remotessd_session", t); localStorage.setItem("remotessd_email", e); }, [s.session, email]);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("page error:", e.message));
  page.on("console", (m) => m.type() === "error" && console.log("console:", m.text().slice(0, 300)));
  page.on("response", (r) => r.status() >= 400 && console.log("http", r.status(), r.request().method(), r.url().slice(0, 140)));
  if (passkey) {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true } });
  }
  return page;
}
const shot = (p, n) => SHOTS && p.screenshot({ path: join(SHOTS, n + ".png") });
const row = (p, name) => p.locator("tr[data-path]", { hasText: name });

// ---- a new drive starts encrypted with remoteSSD's copy of the key; A gets a key and turns on end-to-end mode
const st0 = await j("GET", "/api/e2ee", sA.session);
ok(st0.enabled && st0.server && st0.server.holds && st0.recipients.length === 1, "a new drive starts encrypted, and remoteSSD holds its key");
const A = await open(sA, false);
await A.goto(APP + "/encryption");
await A.getByTestId("e2ee-grant").click();
await A.getByTestId("e2ee-kit-text").waitFor({ timeout: 20000 });
const kit = await A.getByTestId("e2ee-kit-text").textContent();
ok(/^[A-Z2-7 -]{52,}$/.test(kit.trim()), "getting a key for this browser shows the recovery kit");
await shot(A, "e2ee-01-kit");
await A.getByRole("button", { name: "I saved it" }).click();
ok(await poll(async () => (await A.getByTestId("e2ee-recipient").count()) === 3), "this browser, the recovery kit and remoteSSD hold the key");
await A.getByRole("button", { name: "Turn on end-to-end mode" }).click();
await A.getByRole("dialog").getByRole("button", { name: "Turn on end-to-end mode" }).click();
ok(await poll(async () => (await A.getByTestId("e2ee-log").textContent()).includes("Done."), 60000), "turning on end-to-end mode re-keys the drive");
await A.getByRole("dialog", { name: "Re-key" }).getByRole("button", { name: "Close" }).last().click();
ok(await poll(async () => (await A.getByTestId("e2ee-recipient").count()) === 2), "this browser and the recovery kit hold the key");

// ---- A uploads; the drive holds only ciphertext
await A.goto(APP + "/files");
await A.getByTestId("get-started").waitFor({ timeout: 20000 });
ok(!(await A.getByTestId("e2ee-unlock").count()), "a browser key opens the drive without asking");
await A.getByTestId("file-input").setInputFiles([{ name: "secret notes.txt", mimeType: "text/plain", buffer: Buffer.from(HELLO) }, { name: "big model.bin", mimeType: "application/octet-stream", buffer: BIG }]);
ok(await poll(async () => (await row(A, "secret notes.txt").count()) && (await row(A, "big model.bin").count())), "the uploads are listed");
await shot(A, "e2ee-01b-files");
const K0 = (await j("GET", "/api/e2ee", sA.session)).epoch; // the key number after end-to-end mode's re-key
const raw = await j("GET", "/d/-/list?path=/&data=1", sA.session, null, { "x-e2ee": String(K0) });
ok(raw.entries?.length === 2 && !JSON.stringify(raw).includes("secret") && !JSON.stringify(raw).includes("quick brown"), "the server holds only encrypted names and contents");
await row(A, "secret notes.txt").locator(".name").click();
ok(await poll(async () => (await A.getByTestId("preview-text").textContent()).includes("quick brown fox")), "the preview opens the encrypted file");
await shot(A, "e2ee-02-preview");
{
  const [dl] = await Promise.all([A.waitForEvent("download"), A.locator(".modal").getByRole("button", { name: "Download" }).click()]);
  const got = await (await import("node:fs/promises")).readFile(await dl.path(), "utf8");
  ok(dl.suggestedFilename() === "secret notes.txt" && got === HELLO, "Download saves the decrypted file under its name");
}
await A.keyboard.press("Escape");

// ---- a PDF and audio preview from bytes opened in the browser (an end-to-end drive can't stream them), then are removed again
{
  const fx = (n) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", n));
  await A.getByTestId("file-input").setInputFiles([{ name: "doc.pdf", mimeType: "application/pdf", buffer: fx("sample.pdf") }, { name: "sound.mp3", mimeType: "audio/mpeg", buffer: fx("sample.mp3") }]);
  ok(await poll(async () => (await row(A, "doc.pdf").count()) && (await row(A, "sound.mp3").count())), "a PDF and an MP3 upload");
  await row(A, "doc.pdf").locator(".name").click();
  ok(await poll(async () => (await A.locator(".pdf-page").count()) === 6 && await A.locator(".pdf-page canvas").first().evaluate((c) => c.width > 0)), "the preview shows every page of an encrypted PDF");
  await shot(A, "e2ee-02b-pdf");
  await A.getByRole("button", { name: "Next file" }).click(); // secret notes.txt
  await A.getByTestId("preview-text").waitFor();
  await A.getByRole("button", { name: "Next file" }).click();
  ok(await poll(() => A.getByTestId("preview-media").evaluate((m) => m.src.startsWith("blob:") && m.readyState >= 1 && Math.abs(m.duration - 3) < 0.8)), "two arrows on, the MP3 plays from a copy read into the page");
  await A.keyboard.press("Escape");
  for (const n of ["doc.pdf", "sound.mp3"]) {
    await row(A, n).getByRole("button", { name: /^Actions for/ }).click();
    await A.getByRole("menuitem", { name: "Delete" }).click();
    await A.locator(".modal").getByRole("button", { name: "Delete" }).click();
    ok(await poll(async () => (await row(A, n).count()) === 0), `${n} is removed again`);
  }
}

// ---- the CLI opens the drive with the recovery kit and reads what the browser wrote
const cfg = mkdtempSync(join(tmpdir(), "e2ee-web-"));
const ck = (await j("POST", "/api/keys", sA.session, { name: "Desktop: cli" })).key;
const run = (args, input) => { const r = spawnSync(process.execPath, [cli, ...args], { input, env: { ...process.env, REMOTESSD_URL: APP, REMOTESSD_KEY: ck, REMOTESSD_CONFIG_DIR: cfg, REMOTESSD_E2EE_KEY_FILE: "" }, maxBuffer: 1 << 26 }); return { code: r.status, out: r.stdout, err: r.stderr.toString() }; };
ok(run(["e2ee", "recover", "--label", "cli"], Buffer.from(kit)).code === 0, "the CLI recovers with the kit");
ok(run(["cat", "/secret notes.txt"]).out.toString() === HELLO, "the CLI reads the small file the browser wrote");
ok(run(["cat", "/big model.bin"]).out.equals(BIG), "the CLI reads the big file the browser wrote");
ok(run(["put", "/from cli.txt", "-"], Buffer.from("written by the CLI")).code === 0, "the CLI writes");
ok(await poll(async () => (await row(A, "from cli.txt").count()) > 0), "the browser shows the CLI's file from the change feed");

// ---- B asks for access with a passkey-protected key; A approves
const B = await open(sB, true);
await B.goto(APP + "/files");
await B.getByTestId("e2ee-unlock").waitFor({ timeout: 20000 });
await B.getByRole("button", { name: "Ask for access from this device" }).click();
await B.getByTestId("e2ee-code").waitFor({ timeout: 20000 });
const code = await B.getByTestId("e2ee-code").textContent();
await shot(B, "e2ee-03-code");
await A.goto(APP + "/encryption");
await A.getByTestId("e2ee-approve-code").fill(code);
await A.getByRole("button", { name: "Approve" }).click();
ok(await poll(async () => (await row(B, "secret notes.txt").count()) > 0, 30000), "B opens the drive once approved");
const stored = await B.evaluate(() => new Promise((res) => { const o = indexedDB.open("remotessd-e2ee"); o.onsuccess = () => { const r = o.result.transaction("keys").objectStore("keys").getAll(); r.onsuccess = () => res(r.result.map((x) => x.how)); }; }));
ok(stored.join() === "prf", "B's device key is kept under its passkey");
await row(B, "big model.bin").locator(".name").click().catch(() => {});
await B.keyboard.press("Escape").catch(() => {});

// ---- local search in A
await A.goto(APP + "/files");
await row(A, "secret notes.txt").waitFor({ timeout: 20000 });
await A.getByLabel("Search").fill("quick brown");
ok(await poll(async () => (await A.locator(".keyrow", { hasText: "/secret notes.txt" }).count()) > 0), "search finds text inside an encrypted file");
await A.getByLabel("Search").fill("");

// ---- B reloads: its passkey key needs the passkey again (the virtual one answers by itself)
await B.reload();
await B.getByTestId("e2ee-unlock").waitFor({ timeout: 20000 });
await B.getByRole("button", { name: "Unlock" }).click();
ok(await poll(async () => (await row(B, "secret notes.txt").count()) > 0), "after a reload, Unlock with the passkey opens the drive again");

// ---- A removes B: the drive is re-keyed in A's tab
await A.goto(APP + "/encryption");
const bRow = A.getByTestId("e2ee-recipient").filter({ hasText: "Browser" }).filter({ hasNotText: "this device" });
await bRow.getByRole("button", { name: "Remove" }).click();
await A.getByRole("button", { name: "Remove and re-key" }).click();
ok(await poll(async () => (await A.getByTestId("e2ee-log").textContent()).includes("Done."), 120000), "removing B re-keys the drive");
console.log("   " + (await A.getByTestId("e2ee-log").textContent()).slice(0, 300));
await shot(A, "e2ee-04-rekeyed");
await A.getByText("Close", { exact: true }).click();
const st = await j("GET", "/api/e2ee", sA.session);
ok(st.epoch === K0 + 1 && st.recipients.length === 3, "the drive uses a new key, held by A, the CLI and the kit");
ok((await j("GET", "/d/-/list?path=/", sB.session, null, { "x-e2ee": String(K0 + 1) })).errno === "EAUTH", "B's sign-in is turned off");

await A.goto(APP + "/files");
await row(A, "secret notes.txt").locator(".name").click();
ok(await poll(async () => (await A.getByTestId("preview-text").textContent()).includes("quick brown fox")), "A reads after the re-key");
ok(run(["cat", "/big model.bin"]).out.equals(BIG) && run(["cat", "/from cli.txt"]).out.toString() === "written by the CLI", "the CLI reads after the re-key");

// ---- the default: remoteSSD holds a copy of the key, and a browser without a key uses the drive
{
  const email2 = `e2ee-srv-web-${Date.now()}@example.com`;
  const s1 = await signIn(email2), s2 = await signIn(email2);
  const ctxOf = async (s) => { const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } }); await ctx.addInitScript(([t, e]) => { localStorage.setItem("remotessd_session", t); localStorage.setItem("remotessd_email", e); }, [s.session, email2]); return ctx.newPage(); };
  const C = await ctxOf(s1);
  await C.goto(APP + "/encryption");
  await C.getByTestId("e2ee-grant").click();
  await C.getByTestId("e2ee-kit-text").waitFor({ timeout: 20000 });
  await C.getByRole("button", { name: "I saved it" }).click();
  ok(await poll(async () => (await C.getByTestId("e2ee-recipient").count()) === 3), "remoteSSD keeps its copy of the key (3 keys)");
  ok(await poll(async () => (await C.getByTestId("e2ee-mode").textContent()).includes("End-to-end mode is off")), "the page says end-to-end mode is off");
  await shot(C, "e2ee-05-server-copy");
  const D = await ctxOf(s2); // the same account in a browser with no device key
  await D.goto(APP + "/files");
  await D.getByTestId("get-started").waitFor({ timeout: 20000 });
  ok(!(await D.getByTestId("e2ee-unlock").count()), "a browser without a key opens the drive without Unlock");
  await D.getByTestId("file-input").setInputFiles([{ name: "plain upload.txt", mimeType: "text/plain", buffer: Buffer.from(HELLO) }, { name: "big.bin", mimeType: "application/octet-stream", buffer: BIG }]);
  ok(await poll(async () => (await row(D, "plain upload.txt").count()) && (await row(D, "big.bin").count())), "it uploads small and big files");
  await row(D, "plain upload.txt").locator(".name").click();
  ok(await poll(async () => (await D.getByTestId("preview-text").textContent()).includes("quick brown fox")), "it previews a file");
  await D.keyboard.press("Escape");
  const raw2 = await j("GET", "/d/-/list?path=/&data=1", s1.session, null, { "x-e2ee": "1" });
  ok(raw2.entries?.length === 2 && !JSON.stringify(raw2).includes("plain upload") && !JSON.stringify(raw2).includes("quick brown"), "the drive stores the browser's uploads encrypted");
  await C.goto(APP + "/files");
  ok(await poll(async () => (await row(C, "big.bin").count()) > 0), "the browser with the key lists the other browser's files");
  await row(C, "big.bin").locator(".name").click().catch(() => {});
  await C.keyboard.press("Escape").catch(() => {});
  await D.getByLabel("Search").fill("quick brown");
  ok(await poll(async () => (await D.locator(".keyrow", { hasText: "/plain upload.txt" }).count()) > 0), "search works in the browser without a key");
  await shot(D, "e2ee-06-no-key");
}

await browser.close();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
