// The page must look as it does in a browser: the same computed styles for the app's main elements.
const fingerprint = () => {
  const cs = (sel, props) => { const el = document.querySelector(sel); return el ? Object.fromEntries(props.map((p) => [p, getComputedStyle(el)[p]])) : null; };
  return {
    stylesheetRules: [...document.styleSheets].reduce((n, s) => { try { return n + s.cssRules.length; } catch { return n; } }, 0),
    body: cs("body", ["fontFamily", "fontSize", "backgroundColor", "margin"]),
    app: cs(".app", ["display", "gridTemplateColumns"]),
    h1: cs("h1", ["fontSize", "fontWeight"]),
    button: cs("button", ["borderRadius", "height", "fontFamily"]),
    svg: cs("svg", ["width", "height"]),
    lexendLoaded: document.fonts.check("15px Lexend"),
  };
};
let browser = null;
async function compareStyles(win, sessionKey, what) {
  if (process.env.SKIP_STYLE_CHECK === "1") return; // needs a screen that draws and a Chromium download
  const size = await win.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const mine = await win.evaluate(fingerprint);
  browser ??= await chromium.launch();
  const page = await browser.newPage({ viewport: size, colorScheme: await win.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") });
  if (sessionKey) await page.addInitScript((k) => localStorage.setItem("remotessd_session", k), sessionKey);
  await page.goto(APP + "/"); await page.waitForLoadState("networkidle"); await sleep(1000);
  const theirs = await page.evaluate(fingerprint);
  await page.close();
  const same = JSON.stringify(mine) === JSON.stringify(theirs);
  check(`${what} is styled as in a browser`, mine.stylesheetRules > 0 && same, same ? `${mine.stylesheetRules} CSS rules, font ${mine.body?.fontFamily.split(",")[0]}` : `desktop ${JSON.stringify(mine)} browser ${JSON.stringify(theirs)}`);
}

// End-to-end test of the desktop app against a dev deployment of the drive Worker, on Linux with FUSE or
// on macOS. Linux, under a virtual display:  xvfb-run -a -s "-screen 0 1280x800x24" node desktop/test/e2e.mjs
// macOS, in a logged-in session:              node desktop/test/e2e.mjs
//   APP_PATH     macOS: test a packaged app (path of remoteSSD.app) instead of the source tree
//
// Environment:
//   APP          origin of a dev deployment (with the TEST_KEY secret set)
//   TEST_KEY     its TEST_KEY secret: sign-in answers carry the link instead of emailing it
//   EMAIL        account to sign in as (default desktop-e2e@example.com)
//   OUT          folder for screenshots and the state log (default ./e2e-out)
//   PLAYWRIGHT   path of the playwright package (default: resolved from ../../web/node_modules)
// It checks: window security settings, the user agent token, the preload bridge, sign-in making a
// "Desktop: <hostname>" key, mounting, tray states while files upload, the tray menu, and the quit
// warning with uploads pending (choosing "Finish uploads, then quit" must leave everything on the drive).
import { appendFileSync, mkdirSync, writeFileSync, mkdtempSync, existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const APP = (process.env.APP || "").replace(/\/+$/, "");
const TEST_KEY = process.env.TEST_KEY;
if (!APP || !TEST_KEY) { console.error("set APP and TEST_KEY"); process.exit(2); }
const EMAIL = process.env.EMAIL || "desktop-e2e@example.com";
const OUT = process.env.OUT || "e2e-out";
mkdirSync(OUT, { recursive: true });
const require = createRequire(import.meta.url);
const { _electron: electron, chromium } = require(process.env.PLAYWRIGHT || join(here, "../../web/node_modules/playwright"));

const home = mkdtempSync(join(tmpdir(), "rssd-desktop-e2e-"));
const MOUNT = join(home, "remoteSSD");
const RUN = `e2e-${Date.now()}`; // a fresh folder on the drive for each run
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok: !!ok, extra }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ": " + extra : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAC = process.platform === "darwin";
const isMounted = (dir) => MAC ? execFileSync("/sbin/mount", { encoding: "utf8" }).includes(` on ${dir} (`)
  : readFileSync("/proc/self/mountinfo", "utf8").includes(` ${dir} `);
const grab = (file) => {
  // The whole screen, so native menus and dialogs are in the picture. On macOS this needs the Screen
  // Recording permission for the program running the test.
  if (MAC) { try { execFileSync("screencapture", ["-x", file]); } catch (e) { console.log("screen grab failed:", e.message); } return; }
  try { execFileSync("python3", ["-c", `from PIL import ImageGrab; ImageGrab.grab(xdisplay=${JSON.stringify(process.env.DISPLAY)}).save(${JSON.stringify(file)})`]); }
  catch (e) { console.log("screen grab failed:", e.message); }
};

const args = [join(here, "..")];
if (process.getuid?.() === 0) args.push("--no-sandbox"); // Chromium's OS sandbox refuses to run as root
// A window screenshot needs a screen that draws (not asleep or locked); without one, go on without it.
const shot = (win, path) => win.screenshot({ path, timeout: 8000 }).catch((e) => console.log("screenshot skipped:", e.message.split("\n")[0]));
const appPath = process.env.APP_PATH;
const appProc = await electron.launch({
  // A locked or sleeping Mac screen occludes the window; keep its renderer running anyway.
  args: [...(appPath ? [] : args), ...(MAC ? ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling"] : [])], timeout: 60000,
  executablePath: appPath ? join(appPath, "Contents", "MacOS", "remoteSSD") : require(join(here, "../node_modules/electron")),
  env: { ...process.env, REMOTESSD_APP_ORIGIN: APP, REMOTESSD_DESKTOP_TEST: "1", REMOTESSD_MOUNT_DIR: MOUNT, HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), REMOTESSD_NO_UPDATES: "1" },
});
const states = [], loadErrors = [];
for (const st of [appProc.process().stdout, appProc.process().stderr]) st.on("data", (b) => appendFileSync(join(OUT, "app.log"), b));
appProc.process().stdout.on("data", (b) => {
  for (const l of b.toString().split("\n")) { if (/ (load failed|stylesheets missing):/.test(l)) loadErrors.push(l.replace(/^\S+ /, "")); const m = / state: (\S+) \((.*)\)$/.exec(l); if (m) states.push({ t: Date.now(), id: m[1], label: m[2] }); }
});
const rssd = (fn, arg) => appProc.evaluate(fn, arg);
const waitState = async (want, ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const s = await rssd(() => globalThis.__rssd?.state()); if (s && want.includes(s.id)) return s; await sleep(200); }
  return rssd(() => globalThis.__rssd?.state());
};

try {
  const win = await appProc.firstWindow();
  // Every request the page makes that fails or answers with an error, for the "no failed asset" check.
  const failed = [];
  win.on("requestfailed", (r) => { if (r.url().startsWith(APP) && r.failure()?.errorText !== "net::ERR_ABORTED") failed.push(`${r.failure()?.errorText} ${r.url()}`); });
  win.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("/api/")) failed.push(`${r.status()} ${r.url()}`); });
  await win.waitForLoadState("load");
  await sleep(1500);
  await shot(win, join(OUT, "1-window-signed-out.png"));
  await compareStyles(win, null, "signed-out page");

  // A stylesheet answered with an HTML page (as the asset host can do right after a deploy) must not
  // leave the app unstyled: the shell notices, clears its cache and reloads.
  await win.route("**/assets/*.css", (r) => r.fulfill({ status: 200, contentType: "text/html", headers: { "x-content-type-options": "nosniff" }, body: "<!doctype html>" }), { times: 1 });
  await win.reload();
  let recovered = false;
  for (let i = 0; i < 40 && !recovered; i++) { await sleep(500); recovered = await win.evaluate(() => [...document.styleSheets].some((s) => { try { return s.cssRules.length > 0; } catch { return false; } })).catch(() => false); }
  check("a stylesheet served as HTML is recovered by reloading", recovered && loadErrors.some((l) => l.includes("stylesheets missing")), loadErrors.join("; "));
  loadErrors.length = 0; failed.length = 0;

  // Window security: the renderer gets nothing but the bridge.
  const prefs = await rssd(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; const p = w.webContents.getLastWebPreferences(); return { sandbox: p.sandbox, contextIsolation: p.contextIsolation, nodeIntegration: p.nodeIntegration }; });
  check("window is sandboxed with context isolation and no node", prefs.sandbox === true && prefs.contextIsolation === true && !prefs.nodeIntegration, JSON.stringify(prefs));
  const page = await win.evaluate(() => ({ ua: navigator.userAgent, shell: Object.keys(window.remoteSSDShell || {}), req: typeof require, proc: typeof process, url: location.origin }));
  check("user agent carries remoteSSD-Desktop", /remoteSSD-Desktop\/\d/.test(page.ua), page.ua.match(/remoteSSD-Desktop\/\S+/)?.[0]);
  check("preload exposes only openExternal and the device key calls", JSON.stringify(page.shell.sort()) === '["e2eeReady","e2eeSeed","openExternal"]' && page.req === "undefined" && page.proc === "undefined", JSON.stringify(page));
  check("window shows the configured origin", page.url === APP, page.url);
  // A link to another origin must not open in the window.
  await win.evaluate(() => { location.href = "https://example.com/"; }).catch(() => {});
  await sleep(800);
  check("outside navigation is kept out of the window", new URL(win.url()).origin === APP, win.url());

  // Sign in through the dev test path: the sign-in answer carries the link instead of emailing it.
  const r = await fetch(`${APP}/api/auth/request`, { method: "POST", headers: { "content-type": "application/json", "x-test-key": TEST_KEY }, body: JSON.stringify({ email: EMAIL }) });
  const { testLink } = await r.json();
  check("test sign-in link issued", !!testLink);
  await win.goto(testLink);
  const s1 = await waitState(["mounted", "error"], 60000);
  check("signing in makes a key and mounts the drive", s1.id === "mounted", s1.label);
  const acct = await rssd(() => globalThis.__rssd.account());
  check(`key is named "Desktop: ${hostname()}"`, acct?.name === `Desktop: ${hostname()}`, JSON.stringify(acct));
  const keyFile = join(await rssd(({ app }) => app.getPath("userData")), "drive-key.json");
  const stored = existsSync(keyFile) ? JSON.parse(readFileSync(keyFile, "utf8")) : {};
  check("key is stored encrypted, not in plain text", ["safeStorage", "aes-256-gcm"].includes(stored.enc) && !readFileSync(keyFile, "utf8").includes("rssd_"), stored.enc + (stored.backend ? ` (${stored.backend})` : ""));
  const session = await win.evaluate(() => localStorage.getItem("remotessd_session"));
  const keys = await (await fetch(`${APP}/api/keys`, { headers: { authorization: `Bearer ${session}` } })).json();
  check("the key shows in the account's key list", keys.keys?.some((k) => k.id === acct?.id && k.name === acct?.name));
  await sleep(1500);
  await shot(win, join(OUT, "2-window-signed-in.png"));
  await compareStyles(win, await win.evaluate(() => localStorage.getItem("remotessd_session")), "files page");
  check("no asset request failed", !failed.length && !loadErrors.length, [...failed, ...loadErrors].join("; ") || "none");
  check("Desktop key is listed in the web app's key list", (await win.evaluate(() => fetch("/api/keys", { headers: { authorization: "Bearer " + localStorage.getItem("remotessd_session") } }).then((r) => r.json()))).keys.some((k) => k.name.startsWith("Desktop: ")));

  // Files saved in the folder: the tray goes to "Uploading N files" and back to "Mounted".
  const n0 = states.length;
  mkdirSync(join(MOUNT, RUN), { recursive: true });
  const big = randomBytes(40 << 20);
  for (let i = 0; i < 40; i++) writeFileSync(join(MOUNT, RUN, `f${i}.txt`), `file ${i} ${Date.now()}\n`);
  writeFileSync(join(MOUNT, RUN, "big.bin"), big);
  const sU = await waitState(["uploading"], 8000);
  if (sU.id === "uploading") { await rssd(() => globalThis.__rssd.popupMenu()); await sleep(1200); grab(join(OUT, "3-tray-menu-uploading.png")); await rssd(() => globalThis.__rssd.closeMenu()); await sleep(500); }
  const s2 = await waitState(["mounted"], 120000);
  const seen = states.slice(n0).map((s) => s.label);
  check("tray shows uploads, then up to date", seen.some((l) => /^Uploading \d+ file/.test(l)) && s2.id === "mounted", seen.join(" -> "));
  const ls = await (await fetch(`${APP}/d/-/list?path=/${RUN}`, { headers: { authorization: `Bearer ${session}` } })).json();
  check("all saved files reached the drive", ls.entries?.length === 41, `${ls.entries?.length} entries`);

  await win.reload(); await sleep(2500);
  await shot(win, join(OUT, "3b-window-after-uploads.png"));
  await sleep(1000);
  await rssd(() => globalThis.__rssd.popupMenu());
  await sleep(2000);
  grab(join(OUT, "4-tray-menu-mounted.png"));
  const menu = await rssd(() => globalThis.__rssd.menu());
  writeFileSync(join(OUT, "tray-menu.json"), JSON.stringify(menu, null, 2));
  check("tray menu has the expected items", ["Open remoteSSD", "Open folder", "Unmount drive", "Sign out", "Quit remoteSSD"].every((l) => menu.some((i) => i.label === l)), menu.map((i) => i.label).join(" | "));
  await rssd(() => globalThis.__rssd.closeMenu()); await sleep(500);
  if (MAC) {
    // Start at login is a Login Item; turn it on and off again.
    const on = await rssd(() => globalThis.__rssd.loginItem(true)), off = await rssd(() => globalThis.__rssd.loginItem(false));
    check("Start at login adds and removes a Login Item", on === true && off === false, `on=${on} off=${off}`);
  }

  // Quit with an upload pending: the app warns; "Finish uploads, then quit" drains the journal.
  writeFileSync(join(MOUNT, RUN, "last.bin"), randomBytes(12 << 20));
  await waitState(["uploading"], 5000);
  const closed = new Promise((res) => appProc.process().once("exit", res));
  rssd(({ app }) => { setTimeout(() => app.quit(), 10); }).catch(() => {});
  await sleep(2000);
  grab(join(OUT, "5-quit-warning.png"));
  // Default button: Finish uploads, then quit.
  if (MAC) await rssd(() => globalThis.__rssd.answerDialog(1)); else execFileSync("xdotool", ["key", "Return"]);
  await Promise.race([closed, sleep(150000)]);
  const mounted = isMounted(MOUNT);
  check("quit unmounted the folder", !mounted);
  const st = await (await fetch(`${APP}/d/-/stat?path=/${RUN}/last.bin`, { headers: { authorization: `Bearer ${session}` } })).json();
  check("the pending upload finished before quitting", st.size === 12 << 20, `size ${st.size}`);
  writeFileSync(join(OUT, "states.json"), JSON.stringify(states, null, 2));
} catch (e) {
  check("test ran to the end", false, e.stack);
  try { await appProc.close(); } catch {}
} finally {
  try { execFileSync(MAC ? "/sbin/umount" : "fusermount3", MAC ? ["-f", MOUNT] : ["-uz", MOUNT], { stdio: "ignore" }); } catch {}
}
await browser?.close();
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
