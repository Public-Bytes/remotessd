// Release files for the native clients, served from R2:
//   GET /releases/<path>  ->  object "<RELEASES_PREFIX><path>" in the RELEASES bucket (prefix default "releases/")
//   GET /install.sh       ->  "<RELEASES_PREFIX>install.sh"
// Layout: install.sh, mount/latest, mount/<version>/{remotessd-mount-linux-<arch>,SHA256SUMS},
// desktop/linux/{latest-linux.yml,<AppImage and .deb files>}. Upload with release/publish.sh.
// Versioned files never change, so they are cached for a long time; "latest" pointers and feeds briefly.
const TYPES = { sh: "text/x-shellscript; charset=utf-8", yml: "text/yaml; charset=utf-8", json: "application/json",
  txt: "text/plain; charset=utf-8", deb: "application/vnd.debian.binary-package", AppImage: "application/octet-stream" };

export async function releases(req, env, u) {
  const bucket = env.RELEASES;
  const rel = u.pathname === "/install.sh" ? "install.sh" : decodeURIComponent(u.pathname.slice("/releases/".length));
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
  if (!bucket || !rel || rel.split("/").some((s) => s === "" || s === "." || s === "..")) return new Response("not found\n", { status: 404 });
  const key = (env.RELEASES_PREFIX ?? "releases/") + rel;
  const obj = req.method === "HEAD" ? await bucket.head(key) : await bucket.get(key, { range: req.headers });
  if (!obj) return new Response("not found\n", { status: 404 });
  const h = new Headers();
  obj.writeHttpMetadata(h);
  const ext = rel.split(".").pop();
  if (!h.has("content-type")) h.set("content-type", /(^|\/)(latest|SHA256SUMS)$/.test(rel) ? TYPES.txt : TYPES[ext] || "application/octet-stream");
  const pointer = rel === "install.sh" || rel.endsWith("/latest") || /latest[^/]*\.(yml|json)$/.test(rel);
  h.set("cache-control", pointer ? "public, max-age=60" : "public, max-age=31536000, immutable");
  h.set("etag", obj.httpEtag);
  h.set("accept-ranges", "bytes");
  h.set("access-control-allow-origin", "*");
  if (req.method === "HEAD" || !obj.body) { h.set("content-length", String(obj.size)); return new Response(null, { headers: h }); }
  if (obj.range && req.headers.has("range")) {
    const { offset = 0, length = obj.size - offset } = obj.range;
    h.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    return new Response(obj.body, { status: 206, headers: h });
  }
  return new Response(obj.body, { headers: h });
}
