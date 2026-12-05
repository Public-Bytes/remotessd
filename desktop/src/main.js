// remoteSSD desktop app. The window is the hosted web app (a thin shell, so phone apps can wrap the same
// web app); this process adds what a browser can't do: the native mount, a tray icon with its state,
// a drive key kept in the system keyring, and updates.
const { app, BrowserWindow, Tray, Menu, nativeImage, shell, ipcMain, dialog, session, net } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const keyStore = require("./key-store");
const { Mount } = require("./mount");
const { verifyFeed, RELEASE_KEY } = require("./update-check");
const { createUpdater } = require("./updater");
const { createLog } = require("./log-file");

const env = process.env;
const userData = app.getPath("userData");
const settingsFile = path.join(userData, "settings.json");
const keyFile = path.join(userData, "drive-key.json");
const readSettings = () => { try { return JSON.parse(fs.readFileSync(settingsFile, "utf8")); } catch { return {}; } };
const settings = readSettings();

// The one origin the window may show. Everything else opens in the system browser.
function parseOrigin(s) {
  const u = new URL(s);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname))) throw new Error(`${s}: must be https`);
  return u.origin;
}
const ORIGIN = parseOrigin(env.REMOTESSD_APP_ORIGIN || settings.origin || "https://app.remotessd.com");
const RELEASES_URL = env.REMOTESSD_RELEASES || settings.releases || "https://app.remotessd.com/releases";
parseOrigin(RELEASES_URL); // https only, like the window's origin
const RELEASES = RELEASES_URL.replace(/\/+$/, "");
const MOUNT_DIR = path.resolve(env.REMOTESSD_MOUNT_DIR || settings.mountDir || path.join(os.homedir(), "remoteSSD"));
const UA_TOKEN = `remoteSSD-Desktop/${app.getVersion()}`;
const TEST = env.REMOTESSD_DESKTOP_TEST === "1";
const log = createLog({ dir: (() => { try { return app.getPath("logs"); } catch { return null; } })() });
const MAC = process.platform === "darwin";

app.userAgentFallback = `${app.userAgentFallback} ${UA_TOKEN}`;
if (!app.requestSingleInstanceLock()) app.exit(0);

let win = null, tray = null, quitting = false, account = null, lastError = null, busy = null;
const mount = new Mount({ resourcesPath: process.resourcesPath, log });
const sameOrigin = (u) => { try { return new URL(u).origin === ORIGIN; } catch { return false; } };

function openExternal(u) {
  let url;
  try { url = new URL(u); } catch { return; }
  if (["https:", "http:", "mailto:"].includes(url.protocol)) shell.openExternal(url.toString());
}

// ---------- window ----------
const startHidden = process.argv.includes("--hidden") || (MAC && app.getLoginItemSettings().wasOpenedAtLogin);
function createWindow() {
  win = new BrowserWindow({
    width: 1100, height: 760, minWidth: 380, minHeight: 500, show: !startHidden,
    title: "remoteSSD", icon: path.join(__dirname, "..", "assets", "icon.png"), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, "preload.js"), sandbox: true, contextIsolation: true, nodeIntegration: false,
      webviewTag: false, spellcheck: false, navigateOnDragDrop: false },
  });
  win.setMenuBarVisibility(false);
  if (MAC) { win.on("show", () => app.dock?.show()); win.on("hide", () => app.dock?.hide()); }
  win.on("close", (e) => { if (!quitting) { e.preventDefault(); win.hide(); } }); // the tray keeps the app running
  win.webContents.on("did-finish-load", () => { checkSession(); checkStyles(); });
  win.webContents.on("did-navigate-in-page", () => checkSession());
  win.on("focus", () => { checkSession(); if (offline) loadApp(); });
  loadApp();
}

// Every script and stylesheet of the page must have loaded. Right after a deploy, the static asset host
// can answer a new hashed asset with the app's HTML page for a short while; the page refuses it (nosniff)
// and is left unstyled or blank, and the assets' year-long cache lifetime would keep it that way. So
// clear the cache and reload, a few times at most, with growing waits.
let styleRetries = 0, badAsset = false;
async function checkStyles() {
  if (!win || offline || !sameOrigin(win.webContents.getURL())) return;
  const broken = badAsset;
  badAsset = false;
  let bad = broken ? ["(script or stylesheet refused)"] : [];
  try {
    bad = bad.concat(await win.webContents.executeJavaScriptInIsolatedWorld(1002, [{ code: `[...document.querySelectorAll('link[rel="stylesheet"]')]
      .filter((l) => { try { return !l.sheet || l.sheet.cssRules.length === 0; } catch { return true; } }).map((l) => l.href)` }]));
  } catch { return; }
  if (!bad.length) { styleRetries = 0; return; }
  log("stylesheets missing:", bad.join(", "));
  if (styleRetries++ < 4) {
    await session.defaultSession.clearCache();
    setTimeout(() => win.webContents.reloadIgnoringCache(), 3000 * styleRetries);
  }
}

// Like the phone shells, check the service answers before pointing the window at it.
let offline = false;
async function loadApp() {
  try {
    const r = await net.fetch(`${ORIGIN}/api/mobile/compatibility`, { cache: "no-store" });
    const j = await r.json();
    if (j.product !== "remoteSSD") throw new Error("not a remoteSSD service");
    offline = false;
    await win.loadURL(ORIGIN + "/");
  } catch (e) {
    log("service unreachable:", e.message);
    offline = true;
    await win.loadFile(path.join(__dirname, "offline.html"), { query: { origin: ORIGIN } });
    setTimeout(() => { if (offline) loadApp(); }, 15000);
  }
}

app.on("web-contents-created", (_, wc) => {
  wc.on("will-navigate", (e, url) => { if (!sameOrigin(url)) { e.preventDefault(); openExternal(url); } });
  // A redirect may only stay on the app's origin; a file: target (or any other scheme) is dropped, not opened.
  wc.on("will-redirect", (e, url) => { if (!sameOrigin(url)) { e.preventDefault(); openExternal(url); } });
  wc.on("will-attach-webview", (e) => e.preventDefault());
  wc.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: "deny" }; });
});

ipcMain.on("rssd:open-external", (e, url) => {
  if (sameOrigin(e.senderFrame?.url || "")) openExternal(url);
});

// ---------- end-to-end encrypted drives (docs/e2ee.md) ----------
// This computer's device key for a drive (a 32-byte X-Wing seed) is kept with keyStore, in the system
// keychain where there is one. The web app asks for it to open the drive key, and the mount gets it on stdin.
const e2eeFile = (drive) => path.join(userData, `e2ee-${drive}.json`);
const e2eeSeed = (drive) => keyStore.load(e2eeFile(drive))?.seed || null;
ipcMain.handle("rssd:e2ee-seed", (e, drive, create) => {
  if (!sameOrigin(e.senderFrame?.url || "") || !/^[0-9a-f]{20}$/.test(drive)) return null;
  let seed = e2eeSeed(drive);
  if (!seed && create === true) {
    seed = require("node:crypto").randomBytes(32).toString("base64url");
    keyStore.save(e2eeFile(drive), { seed });
  }
  return seed;
});
// The web app opened the drive key: (re)start the mount with the device key, unless it already has it.
ipcMain.on("rssd:e2ee-ready", (e, drive) => {
  if (!sameOrigin(e.senderFrame?.url || "") || !account || account.drive !== drive) return;
  if (mount.ours && mount.cfg?.e2ee) return;
  (async () => { if (mount.ours) await mount.stop(); doMount(); })();
});

// ---------- sign-in: the web app's session makes a key for this computer ----------
const getSession = async () => {
  if (!win || offline || !sameOrigin(win.webContents.getURL())) return undefined;
  try {
    // An isolated world, so page scripts can't change what this reads.
    const r = await win.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: 'localStorage.getItem("remotessd_session")' }]);
    return r || null;
  } catch { return undefined; }
};
async function api(p, sessionKey, init = {}) {
  const r = await net.fetch(ORIGIN + p, { ...init, headers: { authorization: `Bearer ${sessionKey}`, "content-type": "application/json", "x-client": "desktop" } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
const driveOf = (k) => (/^rssd_([0-9a-f]{20})_/.exec(k || "") || [])[1];

// Signing out in the web app signs the desktop app out too. Only a session seen and then gone counts: a
// session that expired while the app was closed doesn't stop a working mount.
let checking = false, sawSession = false;
async function checkSession() {
  if (checking) return;
  checking = true;
  try {
    const s = await getSession();
    if (s === undefined) return;
    if (s) sawSession = true;
    if (s && (!account || account.origin !== ORIGIN || account.drive !== driveOf(s))) {
      const name = `Desktop: ${os.hostname()}`;
      const k = await api("/api/keys", s, { method: "POST", body: JSON.stringify({ name }) });
      if (account?.id && account.origin === ORIGIN) await api(`/api/keys/${account.id}/revoke`, s, { method: "POST" }).catch(() => {});
      account = { origin: ORIGIN, key: k.key, id: k.id, name, drive: k.drive };
      const where = keyStore.save(keyFile, account);
      log(`signed in: made key ${k.id} "${name}" for drive ${k.drive}, stored in ${where}`);
      if (settings.autoMount !== false) doMount();
    } else if (!s && account && sawSession) {
      sawSession = false;
      log("signed out in the web app");
      await signOut({ fromWeb: true });
    }
  } catch (e) { lastError = `sign-in: ${e.message}`; log(lastError); }
  finally { checking = false; update(); }
}
setInterval(checkSession, 3000).unref?.();

async function signOut({ fromWeb = false } = {}) {
  busy = "Signing out…"; update();
  await mount.stop();
  if (!fromWeb) {
    const s = await getSession();
    if (s) {
      if (account?.id) await api(`/api/keys/${account.id}/revoke`, s, { method: "POST" }).catch(() => {});
      await api("/api/auth/logout", s, { method: "POST" }).catch(() => {});
    }
    await session.defaultSession.clearStorageData({ origin: ORIGIN, storages: ["localstorage", "indexdb", "cachestorage", "serviceworkers"] });
    if (win) loadApp();
  }
  account = null; keyStore.remove(keyFile); busy = null; update();
}

// ---------- mount ----------
async function doMount() {
  if (!account) return;
  const seed = e2eeSeed(account.drive);
  mount.configure({ origin: account.origin, key: account.key, drive: account.drive, dir: MOUNT_DIR, e2ee: seed ? JSON.stringify({ v: 1, seed }) : null });
  busy = "Mounting…"; lastError = null; update();
  try { await mount.start(); } catch (e) { lastError = e.message; log("mount:", e.message); }
  busy = null; update();
}
async function doUnmount() {
  busy = "Unmounting (finishing uploads)…"; update();
  const r = await mount.stop();
  if (!r.ok) {
    const { response } = await dialog.showMessageBox(...parentWin(), { type: "warning", buttons: ["Cancel", "Unmount anyway"], defaultId: 0, cancelId: 0,
      message: "The remoteSSD folder is in use", detail: `${r.error || "A program has files open in it."}\n\nUnmount anyway? Programs using it will lose access; saved changes still upload next time.` });
    if (response === 1) await mount.stop({ force: true });
  }
  busy = null; update();
}

// Dialogs sit on the window when it is open, and stand alone when only the tray is showing.
const parentWin = () => (win && win.isVisible() ? [win] : []);
// Tests answer a dialog through __rssd.answerDialog where they can't press a key (macOS without
// accessibility access); the question is logged either way.
let answerDialog = null;
function showDialog(opts) {
  log(`dialog: ${opts.message}`);
  if (!TEST) return dialog.showMessageBox(...parentWin(), opts);
  const ac = new AbortController();
  return new Promise((resolve) => {
    answerDialog = (n) => { ac.abort(); resolve({ response: n }); };
    dialog.showMessageBox(...parentWin(), { ...opts, signal: ac.signal }).then((r) => { answerDialog = null; resolve(r); });
  });
}

// ---------- tray ----------
const icons = {};
// The macOS menu bar takes template images (black and clear), which it tints for light and dark menu bars.
const icon = (name) => icons[name] || (icons[name] = nativeImage.createFromPath(path.join(__dirname, "..", "assets", MAC ? `tray-${name}Template.png` : `tray-${name}.png`)));
let state = { id: "signed-out", label: "Not signed in" }, lastStatus = null;

// What the tray says while the mount keeps files and waits for the drive (status.held).
const HELD = {
  quota: "this month's limit is used up. Files are kept and will upload when it resets",
  full: "the drive is full. Delete or empty Recently deleted to free space",
  key: "the drive doesn't accept this key right now. Files are kept and will upload when it does",
  rate: "the drive is limiting requests from this computer. Files are kept and will upload shortly",
};
function heldText(st) {
  const at = st.retryAt && new Date(st.retryAt);
  return `Paused: ${HELD[st.held] || "the drive can't take files right now. Files are kept"}.` + (at ? ` Next try ${at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.` : "");
}

function computeState(st) {
  if (busy) return { id: "busy", label: busy, icon: "sync" };
  if (!account) return { id: "signed-out", label: lastError ? `Not signed in (${lastError})`.slice(0, 120) : "Not signed in", icon: lastError ? "error" : "offline" };
  if (!mount.cfg || !mount.mounted) {
    if (lastError) return { id: "error", label: `Error: ${lastError}`.slice(0, 120), icon: "error" };
    const crashed = mount.exit && !mount.exit.expected && mount.exit.code !== 0;
    if (crashed) return { id: "error", label: `Error: the mount stopped (${mount.lastLog().slice(0, 80)})`, icon: "error" };
    return { id: "unmounted", label: "Not mounted", icon: "offline" };
  }
  const pending = st?.pending || 0;
  if (st?.refused > 0) return { id: "error", label: `Error: ${st.refused} save${st.refused > 1 ? "s" : ""} refused by the drive`, icon: "error", pending };
  if (st?.held) return { id: "held", label: heldText(st), icon: "offline", pending };
  if (st && (st.live === false || st.retryAt)) return { id: "offline", label: pending ? `Offline, ${pending} change${pending > 1 ? "s" : ""} waiting` : "Offline", icon: "offline", pending };
  if (pending > 0) return { id: "uploading", label: `Uploading ${pending} file${pending > 1 ? "s" : ""}`, icon: "sync", pending };
  return { id: "mounted", label: "Mounted, up to date", icon: "ok", pending: 0 };
}

function buildMenu() {
  const signedIn = !!account, m = mount.cfg && mount.mounted;
  return Menu.buildFromTemplate([
    { label: state.label, enabled: false },
    ...(signedIn ? [{ label: `Drive: ${MOUNT_DIR}`, enabled: false }] : []),
    { type: "separator" },
    { label: "Open remoteSSD", click: () => { win.show(); win.focus(); } },
    { label: "Open folder", enabled: !!m, click: () => shell.openPath(MOUNT_DIR) },
    signedIn && m ? { label: "Unmount drive", enabled: !busy, click: doUnmount } : { label: "Mount drive", enabled: signedIn && !busy, click: doMount },
    { type: "separator" },
    { label: "Start at login", type: "checkbox", checked: autostart.enabled(), click: (i) => autostart.set(i.checked) },
    ...(updater.flow?.menuItem() ? [updater.flow.menuItem()] : []),
    { label: "Check for updates", click: () => updater.check(true) },
    { label: "Sign out", enabled: signedIn && !busy, click: () => signOut() },
    { label: "Quit remoteSSD", click: () => app.quit() },
  ]);
}

let lastKey = "";
function update() {
  if (!tray) return;
  state = computeState(lastStatus);
  const key = `${state.id}|${state.label}|${!!account}|${mount.mounted}|${busy}|${updater.flow?.key()}`;
  if (key === lastKey) return;
  lastKey = key;
  log(`state: ${state.id} (${state.label})`);
  tray.setImage(icon(state.icon || "ok"));
  tray.setToolTip(`remoteSSD: ${state.label}`);
  tray.setContextMenu(buildMenu());
}
async function poll() {
  lastStatus = mount.cfg ? await mount.status() : null;
  update();
}

// ---------- start at login (macOS Login Items; XDG autostart on Linux) ----------
const autostart = MAC ? {
  enabled() { return app.getLoginItemSettings().openAtLogin; },
  set(on) { app.setLoginItemSettings({ openAtLogin: on, args: ["--hidden"] }); },
} : {
  file: path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "autostart", "remotessd.desktop"),
  enabled() { return fs.existsSync(this.file); },
  set(on) {
    if (!on) { try { fs.unlinkSync(this.file); } catch {} return; }
    const exe = env.APPIMAGE || process.execPath;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, `[Desktop Entry]\nType=Application\nName=remoteSSD\nExec="${exe}" --hidden\nIcon=remotessd-desktop\nX-GNOME-Autostart-enabled=true\n`);
  },
};

// ---------- updates (electron-updater, generic provider: <releases>/desktop/linux/latest-linux.yml,
// <releases>/desktop/mac/latest-mac.yml) ----------
const updater = {
  au: null, flow: null,
  init() {
    if (!app.isPackaged || env.REMOTESSD_NO_UPDATES === "1") return;
    try { this.start(require("electron-updater").autoUpdater); } catch (e) { log("updates off:", e.message); }
  },
  // au: electron-updater's autoUpdater, or a stand-in from a test.
  start(au) {
    if (au.setFeedURL) au.setFeedURL({ provider: "generic", url: this.feedBase() });
    au.autoDownload = false; // downloaded only after the feed's signature checks out (verifyFeed below)
    au.logger = { info: log, warn: log, error: log, debug: () => {} };
    this.au = au;
    this.flow = createUpdater({ au, version: app.getVersion(), verify: (info) => this.verifyFeed(info), ask: showDialog,
      restart: restartToInstall, log, onChange: update });
    this.check(false);
    setInterval(() => this.check(false), 6 * 3600 * 1000).unref?.();
  },
  async check(manual) {
    if (!this.flow) { if (manual) showDialog({ message: "Updates are handled by your package manager for this install." }); return; }
    await this.flow.check(manual);
  },
};

Object.assign(updater, {
  feedBase: () => `${RELEASES}/desktop/${MAC ? "mac" : "linux"}`,
  feedName: () => MAC ? "latest-mac.yml" : process.arch === "arm64" ? "latest-linux-arm64.yml" : "latest-linux.yml",
  // Reads the signed feed; throws unless the update electron-updater found is the one it lists.
  async verifyFeed(info) {
    const name = this.feedName(), get = async (u) => {
      // No redirects: Electron's net.fetch leaves Response.url empty, so where one led couldn't be checked.
      const r = await net.fetch(u, { cache: "no-store", redirect: "error" });
      if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    };
    const [feed, sig] = await Promise.all([get(`${this.feedBase()}/${name}`), get(`${this.feedBase()}/${name}.sig`)]);
    verifyFeed({ feed, sig, rel: `desktop/${MAC ? "mac" : "linux"}/${name}`, info, key: env.REMOTESSD_RELEASE_KEY || RELEASE_KEY });
  },
});

// ---------- quit: warn while uploads are pending, then unmount ----------
// Resolves false when the person cancels; otherwise the mount is stopped and quitting is set.
let preparing = null;
function prepareQuit() {
  return preparing || (preparing = (async () => {
    try {
      if (!mount.ours || !mount.mounted) { quitting = true; return true; }
      const st = await mount.status();
      const pending = st?.pending || 0;
      let force = false;
      if (pending > 0) {
        const { response } = await showDialog({ type: "warning", buttons: ["Cancel", "Finish uploads, then quit", "Quit now"], defaultId: 1, cancelId: 0,
          message: `${pending} change${pending > 1 ? "s haven't" : " hasn't"} reached the drive yet`,
          detail: "They are saved on this computer. If you quit now, they upload the next time remoteSSD runs, and other computers won't see them until then." });
        if (response === 0) return false;
        force = response === 2;
      }
      busy = force ? "Quitting…" : "Finishing uploads…"; update();
      let r = await mount.stop({ force });
      if (!r.ok) r = await mount.stop({ force: true });
      quitting = true;
      return true;
    } finally { preparing = null; }
  })());
}
app.on("before-quit", async (e) => {
  if (quitting) return;
  if (!mount.ours || !mount.mounted) { quitting = true; return; }
  e.preventDefault();
  if (await prepareQuit()) app.quit();
});
// The same steps as quitting (uploads finish or the person chooses), then the updater replaces the app
// and starts it again.
let installing = false;
async function restartToInstall() {
  if (installing || (!quitting && !(await prepareQuit()))) return;
  installing = true;
  updater.au.quitAndInstall();
}

// ---------- start ----------
app.on("second-instance", () => { if (win) { win.show(); win.focus(); } });
app.whenReady().then(() => {
  if (MAC) app.dock?.hide(); // a menu-bar app: the window shows in the Dock only while it is open
  account = keyStore.load(keyFile); // safeStorage can decrypt only once the app is ready
  const ua = session.defaultSession.getUserAgent();
  if (!ua.includes(UA_TOKEN)) session.defaultSession.setUserAgent(`${ua} ${UA_TOKEN}`);
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(perm === "clipboard-sanitized-write"));
  session.defaultSession.on("will-download", (e, item) => { e.preventDefault(); openExternal(item.getURL()); });
  // Failed loads from the app's origin go to the log, so a broken page can be diagnosed.
  const appUrls = { urls: [`${ORIGIN}/*`] };
  session.defaultSession.webRequest.onCompleted(appUrls, (d) => {
    const type = String(Object.entries(d.responseHeaders || {}).find(([k]) => k.toLowerCase() === "content-type")?.[1] || "");
    // A script or stylesheet answered with an HTML page is refused by the page (nosniff); see checkStyles.
    const wrongType = ["script", "stylesheet"].includes(d.resourceType) && /text\/html/.test(type);
    if (d.statusCode >= 400 || wrongType) {
      log(`load failed: ${d.statusCode} ${type || "-"} ${d.resourceType} ${d.url.split("?")[0]}`);
      if (["script", "stylesheet"].includes(d.resourceType)) badAsset = true;
    }
  });
  session.defaultSession.webRequest.onErrorOccurred(appUrls, (d) => {
    if (["net::ERR_ABORTED", "net::ERR_CACHE_MISS"].includes(d.error)) return; // navigation aborts and cache-only probes
    log(`load failed: ${d.error} ${d.resourceType} ${d.url.split("?")[0]}`);
    if (["script", "stylesheet"].includes(d.resourceType)) badAsset = true;
  });
  tray = new Tray(icon("offline"));
  // On macOS a click opens the menu, as for every menu-bar item.
  if (!MAC) tray.on("click", () => { win.show(); win.focus(); });
  createWindow();
  update();
  if (account && settings.autoMount !== false) doMount();
  setInterval(poll, 1000);
  updater.init();
  if (TEST) {
    // Hooks for automated tests (Playwright's Electron driver evaluates in this process).
    globalThis.__rssd = { state: () => state, status: () => lastStatus, account: () => account && { id: account.id, drive: account.drive, name: account.name },
      menu: () => buildMenu().items.map((i) => ({ label: i.label, enabled: i.enabled, type: i.type })),
      popupMenu: () => { win.show(); win.focus(); (globalThis.__rssdMenu = buildMenu()).popup({ window: win, x: 40, y: 40 }); },
      closeMenu: () => globalThis.__rssdMenu?.closePopup(win), mountDir: MOUNT_DIR, unmount: doUnmount, mount: doMount, signOut,
      answerDialog: (n) => answerDialog?.(n),
      // Updates with a stand-in autoUpdater (updates are off in a development run): start(au), then check(manual).
      updates: { start: (au) => updater.start(au), check: (manual) => updater.check(manual), state: () => updater.flow && { phase: updater.flow.phase, version: updater.flow.version, percent: updater.flow.percent }, logFile: log.file },
      // Sign in with an existing drive key, without the web page (a locked Mac screen stops the renderer).
      useKey: ({ key, drive }) => { account = { origin: ORIGIN, key, id: null, name: `Desktop: ${os.hostname()}`, drive }; const where = keyStore.save(keyFile, account); doMount(); return where; }, loginItem: (on) => { if (on !== undefined) autostart.set(on); return autostart.enabled(); } };
  }
});
app.on("window-all-closed", () => {}); // stay in the tray
