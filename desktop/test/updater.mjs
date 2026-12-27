// The update flow (src/updater.js) and the log file (src/log-file.js) with a stand-in autoUpdater:
//   node test/updater.mjs
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, existsSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const { createUpdater } = require("../src/updater.js");
const { createLog, redact } = require("../src/log-file.js");

let fails = 0;
const ok = (c, name, extra) => { console.log(`${c ? "PASS" : "FAIL"} ${name}${c || extra === undefined ? "" : " " + JSON.stringify(extra)}`); if (!c) fails++; };
const tick = () => new Promise((r) => setImmediate(r));

// A stand-in for electron-updater's autoUpdater: the test settles each download by hand.
function setup({ available = "0.1.4", verifyError = null, checkError = null, answer = 1 } = {}) {
  const au = new EventEmitter();
  const calls = { check: 0, download: 0, verify: 0, restart: 0 };
  let finish = null;
  au.checkForUpdates = async () => {
    calls.check++;
    if (checkError) throw new Error(checkError);
    return available ? { isUpdateAvailable: true, updateInfo: { version: available } } : { isUpdateAvailable: false };
  };
  au.downloadUpdate = () => { calls.download++; return new Promise((res, rej) => { finish = { res, rej }; }); };
  const dialogs = [], menus = [];
  const u = createUpdater({
    au, version: "0.1.3",
    verify: async () => { calls.verify++; if (verifyError) throw new Error(verifyError); },
    ask: async (o) => { dialogs.push(o); return { response: o.buttons ? answer : 0 }; },
    restart: () => calls.restart++,
    onChange: () => menus.push(u.menuItem()?.label ?? null),
  });
  const done = async (version = available) => { au.emit("update-downloaded", { version }); finish.res([]); await tick(); await tick(); };
  const fail = async (msg) => { finish.rej(new Error(msg)); await tick(); await tick(); };
  return { au, u, calls, dialogs, menus, done, fail };
}

{ // Manual check, update available: told at once, progress in the menu, then asked to restart.
  const t = setup({ answer: 0 });
  const p = t.u.check(true);
  await tick(); await tick();
  ok(t.dialogs[0]?.message === "remoteSSD 0.1.4 is available" && /Downloading it now/.test(t.dialogs[0]?.detail), "a manual check tells the person the update is downloading", t.dialogs);
  ok(t.calls.verify === 1 && t.calls.download === 1, "the feed is verified before the download starts", t.calls);
  ok(t.u.menuItem()?.label === "Downloading update 0.1.4… 0%" && t.u.menuItem().enabled === false, "the menu shows the download", t.u.menuItem());
  t.au.emit("download-progress", { percent: 42.7 });
  ok(t.u.menuItem()?.label === "Downloading update 0.1.4… 42%", "the menu shows download progress", t.u.menuItem());
  await t.u.check(true);
  ok(t.calls.download === 1 && t.calls.check === 1, "a second click doesn't start a second download", t.calls);
  ok(t.dialogs[1]?.message === "remoteSSD 0.1.4 is downloading (42%)", "a second click says it is downloading", t.dialogs[1]);
  await t.done(); await p;
  ok(t.u.phase === "ready" && t.u.menuItem()?.label === "Restart to install 0.1.4" && t.u.menuItem().enabled !== false, "once downloaded the menu offers Restart to install", t.u.menuItem());
  const ask = t.dialogs[2];
  ok(ask?.message === "remoteSSD 0.1.4 is ready to install" && JSON.stringify(ask.buttons) === '["Restart now","Later"]', "a manual check asks to restart now or later", ask);
  ok(t.calls.restart === 1, "Restart now restarts to install", t.calls);
  ok(t.menus.includes("Downloading update 0.1.4… 42%") && t.menus.at(-1) === "Restart to install 0.1.4", "the tray redraws as the download moves on", t.menus);
}

{ // Later, then the menu item installs.
  const t = setup({ answer: 1 });
  const p = t.u.check(true); await tick(); await tick(); await t.done(); await p;
  ok(t.calls.restart === 0, "Later doesn't restart", t.calls);
  t.u.menuItem().click();
  ok(t.calls.restart === 1, "Restart to install in the menu restarts", t.calls);
  await t.u.check(true);
  ok(t.calls.check === 1 && t.dialogs.at(-1)?.message === "remoteSSD 0.1.4 is ready to install", "checking again once downloaded offers the restart, without checking again", t.dialogs.at(-1));
}

{ // Automatic check: no dialogs, the same menu lines.
  const t = setup();
  const p = t.u.check(false); await tick(); await tick();
  ok(t.dialogs.length === 0 && t.u.menuItem()?.label === "Downloading update 0.1.4… 0%", "an automatic check downloads with progress in the menu and no dialog", { d: t.dialogs, m: t.u.menuItem() });
  t.au.emit("download-progress", { percent: 99.9 });
  await t.done(); await p;
  ok(t.dialogs.length === 0 && t.u.menuItem()?.label === "Restart to install 0.1.4", "an automatic download ends with Restart to install and no dialog", { d: t.dialogs, m: t.u.menuItem() });
}

{ // Automatic download, then someone clicks Check: they're told it's downloading, and asked to restart at the end.
  const t = setup({ answer: 1 });
  const p = t.u.check(false); await tick(); await tick();
  t.au.emit("download-progress", { percent: 10 });
  await t.u.check(true);
  ok(t.dialogs[0]?.message === "remoteSSD 0.1.4 is downloading (10%)", "a click during an automatic download says it is downloading", t.dialogs);
  await t.done(); await p;
  ok(t.dialogs[1]?.message === "remoteSSD 0.1.4 is ready to install", "and that person is asked to restart when it is ready", t.dialogs);
}

{ // No update.
  const t = setup({ available: null });
  await t.u.check(true);
  ok(t.dialogs[0]?.message === "remoteSSD 0.1.3 is the newest version." && t.u.menuItem() === null, "a manual check with nothing new says so", t.dialogs);
  const a = setup({ available: null }); await a.u.check(false);
  ok(a.dialogs.length === 0 && a.u.phase === "idle", "an automatic check with nothing new stays quiet");
}

{ // A refused feed: nothing downloads.
  const t = setup({ verifyError: "the update feed's signature doesn't match" });
  await t.u.check(true);
  ok(t.calls.download === 0, "a feed that fails its signature check is not downloaded", t.calls);
  ok(t.dialogs[0]?.message === "Couldn't check for updates" && /signature/.test(t.dialogs[0].detail) && t.u.phase === "idle", "a manual check shows the signature error", t.dialogs);
  const a = setup({ verifyError: "refused" }); await a.u.check(false);
  ok(a.calls.download === 0 && a.dialogs.length === 0 && a.u.phase === "idle" && a.u.menuItem() === null, "an automatic check refuses it quietly and resets", a.u);
}

{ // Download errors.
  const t = setup();
  const p = t.u.check(true); await tick(); await tick();
  t.au.emit("download-progress", { percent: 30 });
  await t.fail("net::ERR_CONNECTION_RESET"); await p;
  ok(t.dialogs[1]?.message === "Couldn't check for updates" && /RESET/.test(t.dialogs[1].detail), "a download error after a manual check shows a dialog", t.dialogs);
  ok(t.u.phase === "idle" && t.u.menuItem() === null && t.menus.at(-1) === null, "and the menu no longer says Downloading", t.menus);
  t.u.check(false); await tick(); await tick();
  ok(t.calls.download === 2, "a later check downloads again", t.calls);
  await t.done();

  const a = setup();
  const q = a.u.check(false); await tick(); await tick();
  await a.fail("HTTP 404"); await q;
  ok(a.dialogs.length === 0 && a.u.phase === "idle" && a.u.menuItem() === null, "an automatic download error resets the menu without a dialog", a.u);

  // electron-updater's error event without the download promise settling.
  const e = setup();
  e.u.check(true); await tick(); await tick();
  e.au.emit("error", new Error("Squirrel failed"));
  ok(e.u.phase === "idle" && e.dialogs.filter((d) => d.message === "Couldn't check for updates").length === 1, "an error event alone ends the download with one dialog", e.dialogs);
  await e.fail("Squirrel failed");
  ok(e.dialogs.filter((d) => d.message === "Couldn't check for updates").length === 1, "the download promise failing too adds no second dialog", e.dialogs);

  const c = setup({ checkError: "getaddrinfo ENOTFOUND" });
  await c.u.check(false);
  ok(c.u.phase === "idle" && c.dialogs.length === 0, "an automatic check that can't reach the feed resets quietly", c.u);
}

{ // The log file.
  const dir = mkdtempSync(join(tmpdir(), "rssd-log-"));
  const lines = [];
  const log = createLog({ dir, max: 300, out: (l) => lines.push(l) });
  log("signed in with", "rssd_0123456789abcdef0123_SeCrEtKeY-xyz", { authorization: "Bearer abc.def" });
  const text = readFileSync(join(dir, "main.log"), "utf8");
  ok(/signed in with rssd_\[key\]/.test(text) && !text.includes("SeCrEt") && !text.includes("abc.def"), "keys and tokens are kept out of the log", text);
  ok(lines.length === 1 && lines[0] === text.trim(), "each line also goes to the console", lines);
  for (let i = 0; i < 20; i++) log(`update check: line ${i}`);
  ok(existsSync(join(dir, "main.old.log")) && statSync(join(dir, "main.log")).size <= 300 + 80, "the log is rotated when it grows past its limit", statSync(join(dir, "main.log")).size);
  ok(readFileSync(join(dir, "main.log"), "utf8").includes("update check: line 19"), "the newest lines are in main.log");
  ok(log.file === join(dir, "main.log"), "the log names its file");
  ok(redact("x Bearer rssd_session_abc y") === "x Bearer [token] y", "a bearer value is blanked", redact("x Bearer rssd_session_abc y"));
  const quiet = createLog({ dir: null, out: () => {} }); quiet("no file");
  ok(quiet.file === null, "without a folder the log goes to the console only");
  rmSync(dir, { recursive: true, force: true });
}

console.log(`${fails} failed`);
process.exit(fails ? 1 : 0);
