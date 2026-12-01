// The only bridge between the web app and the desktop app. It runs sandboxed, so it can reach nothing but
// ipcRenderer; the main process checks the sender's origin and the URL again before acting.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("remoteSSDShell", {
  openExternal: (url) => ipcRenderer.send("rssd:open-external", String(url)),
});
