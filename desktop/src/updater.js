// The update flow behind the tray: check the feed, check its signature, download, then offer a restart.
// It holds the state the tray menu shows (checking, downloading with a percentage, ready to install) so a
// person who asked for an update sees what happens, and a second check doesn't start a second download.
// Electron-free: main.js passes in electron-updater's autoUpdater, the signature check, dialogs and the
// restart, so tests can drive it with stubs.

// au: electron-updater's autoUpdater (autoDownload off); verify(updateInfo): throws unless the signed feed
// lists this update; ask(opts): a message box, resolves { response }; restart(): installs and relaunches;
// onChange(): the tray redraws.
function createUpdater({ au, version, verify, ask, restart, log = () => {}, onChange = () => {} }) {
  const u = {
    phase: "idle", // idle | checking | downloading | ready
    version: null, // the update's version while downloading or ready
    percent: 0,
    manual: false, // someone asked during this check or download: tell them how it ends
  };
  const set = (patch) => { Object.assign(u, patch); onChange(); };
  const fail = (e) => {
    const wasManual = u.manual;
    log("update check:", e?.message || String(e));
    set({ phase: "idle", version: null, percent: 0, manual: false });
    if (wasManual) ask({ type: "warning", message: "Couldn't check for updates", detail: e?.message || String(e) });
  };
  const offerRestart = async () => {
    const { response } = await ask({ type: "info", buttons: ["Restart now", "Later"], defaultId: 0, cancelId: 1,
      message: `remoteSSD ${u.version} is ready to install`,
      detail: "Restart now to install it, or choose Later and use \"Restart to install\" in the menu. It also installs the next time you quit." });
    if (response === 0) u.install();
  };

  au.on("download-progress", (p) => {
    if (u.phase !== "downloading") return;
    const pct = Math.max(0, Math.min(100, Math.floor(p?.percent || 0)));
    if (pct === u.percent) return;
    if (Math.floor(pct / 25) > Math.floor(u.percent / 25)) log(`update ${u.version}: ${pct}% downloaded`);
    set({ percent: pct });
  });
  au.on("update-downloaded", (i) => {
    log(`update ${i?.version || u.version} downloaded; installs on restart or quit`);
    if (u.phase === "downloading") set({ phase: "ready", version: i?.version || u.version, percent: 100 });
  });
  // A download error ends the download here even if the download promise never settles, so the tray
  // doesn't keep saying "Downloading"; check() then leaves the error alone.
  au.on("error", (e) => { if (u.phase === "downloading") fail(e); else log("updater error:", e?.message || String(e)); });

  u.check = async (manual) => {
    if (u.phase === "downloading") {
      if (manual) { u.manual = true; ask({ type: "info", message: `remoteSSD ${u.version} is downloading (${u.percent}%)`, detail: "You'll be asked to restart when it's ready." }); }
      return;
    }
    if (u.phase === "ready") { if (manual) await offerRestart(); return; }
    if (u.phase === "checking") { if (manual) u.manual = true; return; }
    set({ phase: "checking", manual: !!manual });
    let r;
    try {
      r = await au.checkForUpdates();
      if (!r || !r.isUpdateAvailable) {
        const wasManual = u.manual;
        set({ phase: "idle", manual: false });
        if (wasManual) ask({ message: `remoteSSD ${version} is the newest version.` });
        return;
      }
      const next = r.updateInfo?.version;
      log(`update ${next} found; checking the feed's signature`);
      await verify(r.updateInfo);
      set({ phase: "downloading", version: next, percent: 0 });
      log(`update ${next}: signature checks out; downloading`);
      if (u.manual) ask({ type: "info", message: `remoteSSD ${next} is available`, detail: "Downloading it now; you'll be asked to restart when it's ready." });
      await au.downloadUpdate();
    } catch (e) { if (u.phase !== "idle") fail(e); return; }
    if (u.phase === "downloading") set({ phase: "ready", percent: 100 });
    if (u.phase === "ready" && u.manual) { u.manual = false; await offerRestart(); }
  };
  u.install = () => {
    if (u.phase !== "ready") return;
    log(`restarting to install ${u.version}`);
    restart();
  };
  // The tray's update line: null when there's nothing to show.
  u.menuItem = () => {
    if (u.phase === "downloading") return { label: `Downloading update ${u.version}… ${u.percent}%`, enabled: false };
    if (u.phase === "ready") return { label: `Restart to install ${u.version}`, click: () => u.install() };
    if (u.phase === "checking" && u.manual) return { label: "Checking for updates…", enabled: false };
    return null;
  };
  u.key = () => `${u.phase}|${u.version}|${u.percent}|${u.manual}`;
  return u;
}

module.exports = { createUpdater };
