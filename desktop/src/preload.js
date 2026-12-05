// The only bridge between the web app and the desktop app. It runs sandboxed, so it can reach nothing but
// ipcRenderer; the main process checks the sender's origin and the URL again before acting.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("remoteSSDShell", {
  openExternal: (url) => ipcRenderer.send("rssd:open-external", String(url)),
  // End-to-end encrypted drives: this computer's device key, kept in the system keychain by the app.
  e2eeSeed: (drive, create) => ipcRenderer.invoke("rssd:e2ee-seed", String(drive), create === true),
  e2eeReady: (drive) => ipcRenderer.send("rssd:e2ee-ready", String(drive)),
});
