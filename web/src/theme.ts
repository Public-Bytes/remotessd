// Theme: "system" (default), "light" or "dark". The resolved theme goes on <html data-theme>.
export type ThemePref = "system" | "light" | "dark";
const KEY = "remotessd_theme";
const mq = typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: dark)") : null;

export function getThemePref(): ThemePref {
  try { const v = localStorage.getItem(KEY); if (v === "light" || v === "dark") return v; } catch { /* ignore */ }
  return "system";
}
export function setThemePref(p: ThemePref) {
  try { p === "system" ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, p); } catch { /* ignore */ }
  applyTheme();
}
export function applyTheme() {
  const p = getThemePref();
  const dark = p === "dark" || (p === "system" && !!mq?.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}
mq?.addEventListener?.("change", applyTheme);
