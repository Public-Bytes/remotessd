// End-to-end encrypted drive in the desktop app (docs/e2ee.md), on macOS in a logged-in session or on Linux
// with FUSE under a virtual display. Same environment as e2e.mjs (APP, TEST_KEY, OUT, PLAYWRIGHT), plus
// CLI: path of cli/remotessd.mjs (default ../../cli/remotessd.mjs).
// It checks: turning encryption on in the app window keeps the device key with the app's key store (not in
// the page), the mount restarts with that key passed on stdin, a file saved in the mounted folder reaches
// the drive encrypted and shows in the window, and the CLI (opened with the recovery kit) and the mount read
// each other's files.
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const APP = (process.env.APP || "").replace(/\/+$/, ""), TEST_KEY = process.env.TEST_KEY;
if (!APP || !TEST_KEY) { console.error("set APP and TEST_KEY"); process.exit(2); }
const OUT = process.env.OUT || "e2ee-out";
mkdirSync(OUT, { recursive: true });
const CLI = process.env.CLI || join(here, "..", "..", "cli", "remotessd.mjs");
const require = createRequire(import.meta.url);
const { _electron: electron } = require(process.env.PLAYWRIGHT || join(here, "../../web/node_modules/playwright"));
const MAC = process.platform === "darwin";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, name, extra = "") => { if (!c) failed++; console.log(`${c ? "PASS" : "FAIL"} ${name}${extra ? ": " + extra : ""}`); };
const poll = async (f, ms = 30000) => { for (const end = Date.now() + ms; ;) { try { if (await f()) return true; } catch {} if (Date.now() > end) return false; await sleep(300); } };

const home = mkdtempSync(join(tmpdir(), "rssd-desktop-e2ee-"));
const MOUNT = join(home, "remoteSSD");
const EMAIL = `desktop-e2ee-${Date.now()}@example.com`;
const args = [join(here, "..")];
if (process.getuid?.() === 0) args.push("--no-sandbox");
const appProc = await electron.launch({
  args: [...args, ...(MAC ? ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"] : [])], timeout: 60000,
  executablePath: require(join(here, "../node_modules/electron")),
  env: { ...process.env, REMOTESSD_APP_ORIGIN: APP, REMOTESSD_DESKTOP_TEST: "1", REMOTESSD_MOUNT_DIR: MOUNT, HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), REMOTESSD_NO_UPDATES: "1" },
});
const rssd = (fn, arg) => appProc.evaluate(fn, arg);
const state = () => rssd(() => globalThis.__rssd?.state());
const waitState = async (want, ms) => { await poll(async () => want.includes((await state())?.id), ms); return state(); };

try {
  const win = await appProc.firstWindow();
  await win.waitForLoadState("load");
  const shellKeys = await win.evaluate(() => Object.keys(window.remoteSSDShell || {}).sort());
  ok(JSON.stringify(shellKeys) === '["e2eeReady","e2eeSeed","openExternal"]', "the bridge offers openExternal and the device key calls", shellKeys.join());

  const r = await fetch(`${APP}/api/auth/request`, { method: "POST", headers: { "content-type": "application/json", "x-test-key": TEST_KEY }, body: JSON.stringify({ email: EMAIL }) });
  await win.goto((await r.json()).testLink);
  const s1 = await waitState(["mounted", "error"], 60000);
  ok(s1.id === "mounted", "signing in mounts the drive", s1.label);
  const session = await win.evaluate(() => localStorage.getItem("remotessd_session"));
  const drive = /^rssd_([0-9a-f]{20})_/.exec(session)[1];

  // A new drive starts encrypted with remoteSSD holding the key; the window gets its own key.
  await win.goto(APP + "/encryption");
  await win.getByTestId("e2ee-grant").click();
  await win.getByTestId("e2ee-kit-text").waitFor({ timeout: 30000 });
  const kit = (await win.getByTestId("e2ee-kit-text").textContent()).trim();
  await win.getByRole("button", { name: "I saved it" }).click();
  const userData = await rssd(({ app }) => app.getPath("userData"));
  const keyFile = join(userData, `e2ee-${drive}.json`);
  ok(existsSync(keyFile), "the device key is kept by the app", keyFile);
  const seed = await win.evaluate((d) => window.remoteSSDShell.e2eeSeed(d, false), drive);
  ok(seed && !readFileSync(keyFile, "utf8").includes(seed), "the stored device key is encrypted", JSON.parse(readFileSync(keyFile, "utf8")).enc);
  const idb = await win.evaluate(() => new Promise((res) => { const o = indexedDB.open("remotessd-e2ee"); o.onupgradeneeded = () => o.result.createObjectStore("keys"); o.onsuccess = () => { const q = o.result.transaction("keys").objectStore("keys").count(); q.onsuccess = () => res(q.result); }; }));
  ok(idb === 0, "the page stores no key of its own");
  ok(await win.evaluate(() => window.remoteSSDShell.e2eeSeed("../../etc", true)) === null, "a malformed drive id gets nothing");

  // The mount restarts with the key.
  const logFile = () => readdirSync(join(home, MAC ? "Library/Caches" : ".cache"), { recursive: true }).map(String).find((f) => f.endsWith(`mount-${drive}.log`));
  const cacheBase = join(home, MAC ? "Library/Caches" : ".cache");
  const restarted = await poll(async () => (await state())?.id === "mounted" && logFile() && readFileSync(join(cacheBase, logFile()), "utf8").includes("encrypted drive: names and contents are encrypted on this device"), 90000);
  ok(restarted, "the mount restarts with the device key", (await state())?.label);

  // A file saved in the mounted folder reaches the drive encrypted and shows in the window.
  const TEXT = "saved through the mounted folder\n";
  writeFileSync(join(MOUNT, "from mount.txt"), TEXT);
  const raw = async () => (await (await fetch(`${APP}/d/-/list?path=/&data=1`, { headers: { authorization: `Bearer ${session}`, "x-e2ee": "1" } })).json()).entries || [];
  ok(await poll(async () => (await raw()).length === 1, 60000), "the file reaches the drive");
  ok(!JSON.stringify(await raw()).includes("from mount") && !JSON.stringify(await raw()).includes("saved through"), "the drive holds only ciphertext");
  await win.goto(APP + "/files");
  ok(await poll(async () => (await win.locator("tr[data-path]", { hasText: "from mount.txt" }).count()) > 0), "the window lists the file by its name");

  // The CLI, opened with the recovery kit, reads what the mount wrote and writes something the mount reads.
  const cfg = mkdtempSync(join(tmpdir(), "rssd-e2ee-cli-"));
  const ck = (await (await fetch(`${APP}/api/keys`, { method: "POST", headers: { authorization: `Bearer ${session}`, "content-type": "application/json" }, body: JSON.stringify({ name: "Desktop: cli" }) })).json()).key;
  const cli = (a, input) => spawnSync(process.execPath, [CLI, ...a], { input, env: { ...process.env, REMOTESSD_URL: APP, REMOTESSD_KEY: ck, REMOTESSD_CONFIG_DIR: cfg, REMOTESSD_E2EE_KEY_FILE: "" } });
  ok(cli(["e2ee", "recover", "--label", "cli"], kit).status === 0, "the CLI recovers with the kit");
  ok(cli(["cat", "/from mount.txt"]).stdout.toString() === TEXT, "the CLI reads the mount's file");
  ok(cli(["put", "/from cli.txt", "-"], "written by the CLI\n").status === 0, "the CLI writes");
  ok(await poll(() => existsSync(join(MOUNT, "from cli.txt")) && readFileSync(join(MOUNT, "from cli.txt"), "utf8") === "written by the CLI\n", 60000), "the mount shows and reads the CLI's file");

  await win.screenshot({ path: join(OUT, "e2ee-desktop.png"), timeout: 8000 }).catch(() => {});
  await rssd(({ app }) => { setTimeout(() => app.exit(0), 10); }).catch(() => {});
  await sleep(3000);
} catch (e) {
  ok(false, "test ran to the end", e.stack);
} finally {
  try { await appProc.close(); } catch {}
  try { execFileSync(MAC ? "/sbin/umount" : "fusermount3", MAC ? ["-f", MOUNT] : ["-uz", MOUNT], { stdio: "ignore" }); } catch {}
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
