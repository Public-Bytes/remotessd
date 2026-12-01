// Which client is this page running in? The desktop (Electron) and phone (Capacitor) apps are thin shells
// that load this web app. They are detected by Capacitor's own flag or a user-agent token they add.
//
// Contract for shell builders:
// - Add "remoteSSD-Desktop/<version>" (Electron) or "remoteSSD-Mobile/<version>" (Capacitor) to the user agent.
// - Optionally expose window.remoteSSDShell = { openExternal(url): void } (Electron preload, contextBridge).
//   Without it, Capacitor's Browser plugin is used if present, then window.open(url, "_blank").
// - Links to /d/-/read?...&dl=1 are short-lived download links and should open in the system browser.

declare global {
  interface Window {
    Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string; Plugins?: Record<string, any> };
    remoteSSDShell?: { openExternal?: (url: string) => void };
  }
}

const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
export const isCapacitor = typeof window !== "undefined" && !!window.Capacitor?.isNativePlatform?.();
export const isDesktopShell = /remoteSSD-Desktop/i.test(ua);
export const isMobileShell = isCapacitor || /remoteSSD-Mobile/i.test(ua);
export const inShell = isDesktopShell || isMobileShell;
export const shellName = isDesktopShell ? "desktop" : isMobileShell ? "mobile" : "browser";

// Opens a URL outside the app: the system browser in a shell, a new tab in a browser.
export function openExternal(url: string) {
  if (window.remoteSSDShell?.openExternal) return window.remoteSSDShell.openExternal(url);
  const browser = window.Capacitor?.Plugins?.Browser;
  if (isCapacitor && browser?.open) return browser.open({ url });
  window.open(url, isCapacitor ? "_system" : "_blank", "noopener");
}

// A download. In a shell it goes to the system browser (web views don't save files well); in a browser the
// link's Content-Disposition makes it a normal download that streams to disk.
export function startDownload(url: string) {
  if (inShell) return openExternal(url);
  const a = document.createElement("a");
  a.href = url; a.rel = "noopener"; a.download = "";
  document.body.appendChild(a); a.click(); a.remove();
}
