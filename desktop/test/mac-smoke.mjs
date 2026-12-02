// Smoke test of the packaged macOS app without its window: sign in with a drive key, mount, the helper
// (control socket, NFS credentials check), file operations and links, upload, tray states and menu,
// Login Items, and quitting with an upload pending. For a Mac whose screen is
// locked (the window's page doesn't run there); test/e2e.mjs covers the window.
//
//   APP_PATH     path of remoteSSD.app
//   APP          origin of a dev deployment; DRIVE_KEY a key for DRIVE (default "main") on it
//   PLAYWRIGHT   path of the playwright package
//   NO_KEYRING   1: keep the key in the encrypted file instead of the Keychain (a locked screen can't
//                answer the Keychain's password prompt)
import { writeFileSync, mkdtempSync, readFileSync, realpathSync, renameSync, existsSync, symlinkSync, lstatSync, readlinkSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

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

// One NFSv3 GETATTR call (of a made-up handle) with AUTH_UNIX credentials of uid: "accepted" if the
// server answered the call (with an error about the handle), "denied" if it refused the credentials.
function nfsGetattr(port, uid) {
  const host = Buffer.from("probe\0\0\0");
  const cred = Buffer.alloc(4 + 4 + host.length + 4 + 4 + 4);
  let o = 0; cred.writeUInt32BE(0, o); cred.writeUInt32BE(5, o += 4); host.copy(cred, o += 4); o += host.length;
  cred.writeUInt32BE(uid, o); cred.writeUInt32BE(20, o += 4); cred.writeUInt32BE(0, o += 4);
  const head = Buffer.alloc(24); [0x5eed, 0, 2, 100003, 3, 1].forEach((v, i) => head.writeUInt32BE(v, i * 4));
  const fh = Buffer.alloc(4 + 32); fh.writeUInt32BE(32, 0);
  const auth = (b) => { const h = Buffer.alloc(8); h.writeUInt32BE(1, 0); h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };
  const body = Buffer.concat([head, auth(cred), Buffer.alloc(8), fh]);
  const mark = Buffer.alloc(4); mark.writeUInt32BE((0x80000000 | body.length) >>> 0);
  return new Promise((res) => {
    let buf = Buffer.alloc(0);
    const s = net.connect(port, "127.0.0.1", () => s.write(Buffer.concat([mark, body])));
    s.setTimeout(5000, () => { s.destroy(); res("timeout"); });
    s.on("data", (d) => { buf = Buffer.concat([buf, d]); if (buf.length >= 16) { s.destroy(); res(buf.readUInt32BE(12) === 0 ? "accepted" : "denied"); } });
    s.on("error", () => res("closed")); s.on("close", () => res("closed"));
  });
}
try {
  for (let i = 0; i < 50 && !(await rssd(() => !!globalThis.__rssd)); i++) await sleep(200);
  const where = await rssd((_, a) => globalThis.__rssd.useKey(a), { key: DRIVE_KEY, drive: DRIVE });
  const s1 = await waitState(["mounted", "error"], 60000);
  check("the app mounts the drive", s1.id === "mounted", s1.label);
  check("the mount is an NFS mount of 127.0.0.1", execFileSync("/sbin/mount", { encoding: "utf8" }).split("\n").some((l) => /^127\.0\.0\.1:\/\S* on /.test(l) && l.includes(` on ${MOUNT} (nfs`)));
  const keyFile = join(await rssd(({ app }) => app.getPath("userData")), "drive-key.json");
  const rec = JSON.parse(readFileSync(keyFile, "utf8"));
  check("the key is stored encrypted", ["safeStorage", "aes-256-gcm"].includes(rec.enc) && !readFileSync(keyFile, "utf8").includes(DRIVE_KEY), `${where}`);

  // The helper: the app's own binary, controlled through a private unix socket, its NFS server answering
  // only this user's credentials.
  const cache = join(home, "Library", "Caches", "remotessd", `mount-${DRIVE}`);
  const pid = readFileSync(join(cache, "lock"), "utf8").trim();
  const cmd = execFileSync("/bin/ps", ["-o", "command=", "-p", pid], { encoding: "utf8" }).trim();
  check("the helper is the app's own remotessd-mount", cmd.startsWith(join(APP_PATH, "Contents", "Resources", "bin", "remotessd-mount")) && !/ -stats\b/.test(cmd), cmd);
  const sjson = JSON.parse(readFileSync(join(cache, "status.json"), "utf8"));
  const sock = sjson.stats?.startsWith("unix:") ? sjson.stats.slice(5) : join(cache, "control.sock"); // in /tmp when the cache path is too long
  const live = await new Promise((res) => http.get({ socketPath: sock, path: "/status", timeout: 3000 }, (r) => { let b = ""; r.on("data", (c) => (b += c)); r.on("end", () => { try { res(JSON.parse(b)); } catch { res(null); } }); }).on("error", () => res(null)));
  check("the control endpoint is the private unix socket", sjson.stats === `unix:${sock}` && statSync(sock).isSocket() && (statSync(dirname(sock)).mode & 0o077) === 0 && (statSync(cache).mode & 0o077) === 0 && live && typeof live.pending === "number", `${sjson.stats} live=${JSON.stringify(live)?.slice(0, 80)}`);
  const port = Number(/:(\d+) \(LISTEN\)/.exec(execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-p", pid, "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8" }))?.[1]);
  const asOther = await nfsGetattr(port, 4242), asMe = await nfsGetattr(port, process.getuid());
  check("the NFS server refuses another user's credentials", asOther === "denied" && asMe === "accepted", `port ${port}: uid 4242 ${asOther}, uid ${process.getuid()} ${asMe}`);

  const f = join(MOUNT, `${RUN}-rw.txt`), f2 = join(MOUNT, `${RUN}-renamed.txt`);
  writeFileSync(f, "hello from the mac\n");
  const back = readFileSync(f, "utf8");
  renameSync(f, f2);
  check("write, read back and rename", back === "hello from the mac\n" && !existsSync(f) && readFileSync(f2, "utf8") === back);
  symlinkSync(`${RUN}-renamed.txt`, join(MOUNT, `${RUN}-link`));
  symlinkSync("/usr/bin/true", join(MOUNT, `${RUN}-abs-link`));
  const l1 = lstatSync(join(MOUNT, `${RUN}-link`)), l2 = lstatSync(join(MOUNT, `${RUN}-abs-link`));
  check("symlinks made on the Mac show as links", l1.isSymbolicLink() && readlinkSync(join(MOUNT, `${RUN}-link`)) === `${RUN}-renamed.txt` &&
    readFileSync(join(MOUNT, `${RUN}-link`), "utf8") === back && l2.isSymbolicLink() && readlinkSync(join(MOUNT, `${RUN}-abs-link`)) === "/usr/bin/true");

  for (let i = 0; i < 40; i++) writeFileSync(join(MOUNT, `${RUN}-f${i}.txt`), `file ${i}\n`);
  writeFileSync(join(MOUNT, `${RUN}-big.bin`), randomBytes(40 << 20));
  const n0 = states.length;
  await waitState(["uploading"], 8000);
  const s2 = await waitState(["mounted"], 120000);
  check("tray shows uploads, then up to date", states.slice(n0).some((l) => /^Uploading/.test(l)) && s2.id === "mounted", states.slice(n0).join(" -> "));
  const ls = await (await fetch(`${APP}/d/${DRIVE}/list?path=/`, { headers: hdr })).json();
  check("all saved files reached the drive", ls.entries.filter((e) => e.path.startsWith(`/${RUN}-`)).length === 44); // 40 small, big, renamed, 2 links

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
