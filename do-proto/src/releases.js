// Release files for the native clients, served from R2:
//   GET /releases/<path>  ->  object "<RELEASES_PREFIX><path>" in the RELEASES bucket (prefix default "releases/")
//   GET /install.sh       ->  "<RELEASES_PREFIX>install.sh"
// In production RELEASES is a bucket of its own; it may also be the chunk bucket, so nothing outside the
// prefix is ever served, and an empty prefix (or one not ending in "/") serves nothing at all.
// Layout: install.sh, mount/latest, mount/<version>/{remotessd-mount-linux-<arch>,SHA256SUMS},
// desktop/linux/{latest-linux.yml,<AppImage and .deb files>}. Upload with release/publish.sh.
// Versioned files never change, so they are cached for a long time; "latest" pointers and feeds briefly.
const TYPES = { sh: "text/x-shellscript; charset=utf-8", yml: "text/yaml; charset=utf-8", json: "application/json",
  txt: "text/plain; charset=utf-8", deb: "application/vnd.debian.binary-package", AppImage: "application/octet-stream" };

export async function releases(req, env, u) {
  const bucket = env.RELEASES, prefix = env.RELEASES_PREFIX ?? "releases/";
  let rel;
  try { rel = u.pathname === "/install.sh" ? "install.sh" : decodeURIComponent(u.pathname.slice("/releases/".length)); } catch { rel = ""; }
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
  if (!bucket || !prefix || !prefix.endsWith("/") || !rel || /[\\\x00-\x1f]/.test(rel) || rel.split("/").some((s) => s === "" || s === "." || s === ".."))
    return new Response("not found\n", { status: 404 });
  const key = prefix + rel;
  const ranges = req.method === "GET" && /^bytes=(\d*-\d*)(,\s*\d*-\d*)+$/.test(req.headers.get("range") || "") ? req.headers.get("range") : null;
  if (ranges) return multiRange(bucket, key, rel, ranges);
  if (rel === "install.sh" && req.method === "GET") return installScript(bucket, key, u);
  const obj = req.method === "HEAD" ? await bucket.head(key) : await bucket.get(key, { range: req.headers });
  if (!obj) return new Response("not found\n", { status: 404 });
  const h = new Headers();
  obj.writeHttpMetadata(h);
  if (!h.has("content-type")) h.set("content-type", typeOf(rel));
  h.set("cache-control", cacheOf(rel));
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

const typeOf = (rel) => /(^|\/)(latest|SHA256SUMS)$/.test(rel) || rel.endsWith(".sig") ? TYPES.txt : TYPES[rel.split(".").pop()] || "application/octet-stream";
const cacheOf = (rel) => rel === "install.sh" || /(^|\/)latest(\.sig)?$/.test(rel) || /latest[^/]*\.(yml|json)(\.sig)?$/.test(rel)
  ? "public, max-age=60" : "public, max-age=31536000, immutable";

// install.sh downloads from the production release host unless told otherwise. Served by another
// deployment (staging, a self-hosted copy), it should install from that deployment, so the default
// release host is replaced with the origin it was fetched from.
const DEFAULT_RELEASES = "https://app.remotessd.com/releases";
async function installScript(bucket, key, u) {
  const obj = await bucket.get(key);
  if (!obj) return new Response("not found\n", { status: 404 });
  const text = (await obj.text()).replaceAll(DEFAULT_RELEASES, `${u.origin}/releases`);
  return new Response(text, { headers: { "content-type": TYPES.sh, "cache-control": cacheOf("install.sh"), "access-control-allow-origin": "*" } });
}

// Several ranges in one request (multipart/byteranges), at most MAX_RANGES: each part is one R2 read, so
// an unbounded list would turn one request into thousands of reads. The desktop app's updater asks for
// one range per request (useMultipleRangeRequest: false).
const MAX_RANGES = 16;
async function multiRange(bucket, key, rel, header) {
  const head = await bucket.head(key);
  if (!head) return new Response("not found\n", { status: 404 });
  const size = head.size, parts = [];
  for (const spec of header.slice(6).split(",")) {
    const [a, b] = spec.trim().split("-");
    let start = a === "" ? size - Number(b) : Number(a);
    const end = a === "" || b === "" ? size - 1 : Math.min(Number(b), size - 1);
    start = Math.max(0, start);
    if (start <= end) parts.push([start, end]);
  }
  if (!parts.length) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  if (parts.length > MAX_RANGES) return new Response(`too many ranges (at most ${MAX_RANGES})\n`, { status: 400 });
  const boundary = "rssd" + crypto.randomUUID().replace(/-/g, "");
  const enc = new TextEncoder(), type = head.httpMetadata?.contentType || typeOf(rel);
  const { readable, writable } = new TransformStream();
  (async () => {
    const w = writable.getWriter();
    try {
      for (const [start, end] of parts) {
        await w.write(enc.encode(`\r\n--${boundary}\r\nContent-Type: ${type}\r\nContent-Range: bytes ${start}-${end}/${size}\r\n\r\n`));
        const obj = await bucket.get(key, { range: { offset: start, length: end - start + 1 } });
        const rd = obj.body.getReader();
        for (let r; !(r = await rd.read()).done;) await w.write(r.value);
      }
      await w.write(enc.encode(`\r\n--${boundary}--\r\n`));
      await w.close();
    } catch (e) { await w.abort(e).catch(() => {}); }
  })();
  return new Response(readable, { status: 206, headers: { "content-type": `multipart/byteranges; boundary=${boundary}`,
    "cache-control": cacheOf(rel), etag: head.httpEtag, "access-control-allow-origin": "*" } });
}
