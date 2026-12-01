// Smoke test of the packaged macOS app without its window: sign in with a drive key, mount, upload,
// tray states and menu, Login Items, and quitting with an upload pending. For a Mac whose screen is
// locked (the window's page doesn't run there); test/e2e.mjs covers the window.
//
//   APP_PATH     path of remoteSSD.app
//   APP          origin of a dev deployment; DRIVE_KEY a key for DRIVE (default "main") on it
//   PLAYWRIGHT   path of the playwright package
//   NO_KEYRING   1: keep the key in the encrypted file instead of the Keychain (a locked screen can't
//                answer the Keychain's password prompt)
import { writeFileSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { _electron: electron } = require(process.env.PLAYWRIGHT || "playwright");
const { APP, DRIVE_KEY, APP_PATH } = process.env, DRIVE = process.env.DRIVE || "main";
const home = realpathSync(mkdtempSync(join(tmpdir(), "rssd-mac-smoke-")));
const MOUNT = join(home, "remoteSSD"), RUN = `smoke-${Date.now()}`;
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok: !!ok, extra }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ": " + extra : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isMounted = () => execFileSync("/sbin/mount", { encoding: "utf8" }).includes(` on ${MOUNT} (`);

const appProc = await electron.launch({
  executablePath: join(APP_PATH, "Contents", "MacOS", "remoteSSD"), timeout: 60000,
  args: [`--user-data-dir=${join(home, "userData")}`],
  env: { ...process.env, REMOTESSD_APP_ORIGIN: APP, REMOTESSD_DESKTOP_TEST: "1", REMOTESSD_MOUNT_DIR: MOUNT, HOME: home, REMOTESSD_NO_UPDATES: "1",
    ...(process.env.NO_KEYRING === "1" ? { REMOTESSD_NO_KEYRING: "1" } : {}) },
});
const states = [], dialogs = [];
appProc.process().stdout.on("data", (b) => { for (const l of b.toString().split("\n")) { if (/ dialog: /.test(l)) dialogs.push(l.replace(/^.* dialog: /, "")); const m = / state: (\S+) \((.*)\)$/.exec(l); if (m) states.push(m[2]); } });
const rssd = (fn, arg) => appProc.evaluate(fn, arg);
const waitState = async (want, ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const s = await rssd(() => globalThis.__rssd?.state()); if (s && want.includes(s.id)) return s; await sleep(200); }
  return rssd(() => globalThis.__rssd?.state());
};
const hdr = { "x-key": DRIVE_KEY };
try {
  for (let i = 0; i < 50 && !(await rssd(() => !!globalThis.__rssd)); i++) await sleep(200);
  const where = await rssd((_, a) => globalThis.__rssd.useKey(a), { key: DRIVE_KEY, drive: DRIVE });
  const s1 = await waitState(["mounted", "error"], 60000);
  check("the app mounts the drive", s1.id === "mounted", s1.label);
  check("the mount is an NFS mount of 127.0.0.1", execFileSync("/sbin/mount", { encoding: "utf8" }).split("\n").some((l) => l.startsWith("127.0.0.1:/ on " + MOUNT + " (nfs")));
  const keyFile = join(await rssd(({ app }) => app.getPath("userData")), "drive-key.json");
  const rec = JSON.parse(readFileSync(keyFile, "utf8"));
  check("the key is stored encrypted", ["safeStorage", "aes-256-gcm"].includes(rec.enc) && !readFileSync(keyFile, "utf8").includes(DRIVE_KEY), `${where}`);

  for (let i = 0; i < 40; i++) writeFileSync(join(MOUNT, `${RUN}-f${i}.txt`), `file ${i}\n`);
  writeFileSync(join(MOUNT, `${RUN}-big.bin`), randomBytes(40 << 20));
  const n0 = states.length;
  await waitState(["uploading"], 8000);
  const s2 = await waitState(["mounted"], 120000);
  check("tray shows uploads, then up to date", states.slice(n0).some((l) => /^Uploading/.test(l)) && s2.id === "mounted", states.slice(n0).join(" -> "));
  const ls = await (await fetch(`${APP}/d/${DRIVE}/list?path=/`, { headers: hdr })).json();
  check("all saved files reached the drive", ls.entries.filter((e) => e.path.startsWith(`/${RUN}-`)).length === 41);

  const menu = await rssd(() => globalThis.__rssd.menu());
  writeFileSync(join(process.env.OUT || ".", "mac-menu.json"), JSON.stringify(menu, null, 2));
  check("menu-bar menu has the Linux tray's items", ["Open remoteSSD", "Open folder", "Unmount drive", "Start at login", "Check for updates", "Sign out", "Quit remoteSSD"].every((l) => menu.some((i) => i.label === l)), menu.map((i) => i.label).join(" | "));
  const on = await rssd(() => globalThis.__rssd.loginItem(true)), off = await rssd(() => globalThis.__rssd.loginItem(false));
  check("Start at login adds and removes a Login Item", on === true && off === false, `on=${on} off=${off}`);

  writeFileSync(join(MOUNT, `${RUN}-last.bin`), randomBytes(24 << 20));
  await waitState(["uploading"], 5000);
  const closed = new Promise((res) => appProc.process().once("exit", res));
  rssd(({ app }) => { setTimeout(() => app.quit(), 10); }).catch(() => {});
  await sleep(1500);
  await rssd(() => globalThis.__rssd.answerDialog(1)).catch(() => {});
  await Promise.race([closed, sleep(150000)]);
  check("quit with an upload pending asks, then finishes it", dialogs.length > 0 && !isMounted(), dialogs.join("; "));
  const st = await (await fetch(`${APP}/d/${DRIVE}/stat?path=/${RUN}-last.bin`, { headers: hdr })).json();
  check("the pending upload reached the drive before quitting", st.size === 24 << 20, `size ${st.size}`);
} catch (e) {
  check("test ran to the end", false, e.stack);
  try { await appProc.close(); } catch {}
} finally {
  if (isMounted()) try { execFileSync("/sbin/umount", ["-f", MOUNT]); } catch {}
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
