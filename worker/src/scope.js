// A key's folder scope, as stored in keys.scope: null (the whole drive), one folder ("/projects"), or
// several folders as a JSON list ('["/a","/b"]'). Paths always start with "/", so the two forms can't be
// confused. A key with several folders reaches each of them and what is inside them.

const cache = new Map();
// The folders of a scope, or null for the whole drive.
export function folders(scope) {
  if (!scope) return null;
  if (scope[0] !== "[") return [scope];
  let f = cache.get(scope);
  if (!f) { f = JSON.parse(scope); if (cache.size > 500) cache.clear(); cache.set(scope, f); }
  return f;
}
const under = (f, p) => p === f || p.startsWith(f + "/");
// p is one of the folders or inside one.
export const inScope = (scope, p) => !scope || folders(scope).some((f) => under(f, p));
// p is a folder above one of the folders (on the way down to it).
export const ancestorOf = (p, scope) => !!scope && folders(scope).some((f) => p !== f && (p === "/" || f.startsWith(p + "/")));
// The folders of a scope below p (those p is an ancestor of).
export const below = (p, scope) => (folders(scope) || []).filter((f) => p !== f && (p === "/" || f.startsWith(p + "/")));
// The stored form of a list of folders: "/" anywhere means the whole drive (null); folders inside another
// listed folder are dropped; one folder is stored as is.
export function scopeOf(list) {
  const fs = [...new Set(list.map((p) => "/" + String(p || "").split("/").filter(Boolean).join("/")))].sort();
  if (!fs.length || fs.includes("/")) return null;
  const top = fs.filter((f) => !fs.some((g) => g !== f && under(g, f)));
  return top.length === 1 ? top[0] : JSON.stringify(top);
}
// The scope with each folder passed through fn (for example encrypting the names), in the stored form.
export function mapScope(scope, fn) {
  const fs = folders(scope);
  if (!fs) return null;
  return fs.length === 1 ? fn(fs[0]) : JSON.stringify(fs.map(fn));
}
// For people and agents: "/a" or "/a, /b"; "/" for the whole drive.
export const scopeLabel = (scope) => (folders(scope) || ["/"]).join(", ");
