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

// Several ranges in one request (multipart/byteranges), as the desktop app's updater asks for the blocks
// of a differential update. Parts follow in the order asked, but runs of ascending parts less than
// RANGE_GAP apart are read from R2 as one range and sliced, so a request costs a few R2 reads rather than
// one per part. RANGE_MAX parts and RANGE_BYTES bytes in all bound what one request can cost; past either
// the request is refused (400), and the updater falls back to downloading the whole file.
const RANGE_MAX = 256, RANGE_GAP = 64 * 1024, RANGE_BYTES = 64 * 1024 * 1024;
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
  if (parts.length > RANGE_MAX) return new Response(`too many ranges (at most ${RANGE_MAX})\n`, { status: 400 });
  if (parts.reduce((n, [s, e]) => n + e - s + 1, 0) > RANGE_BYTES) return new Response(`ranges too large (at most ${RANGE_BYTES} bytes in all)\n`, { status: 400 });
  const groups = [];
  for (const p of parts) {
    const g = groups[groups.length - 1], last = g && g[g.length - 1];
    if (last && p[0] > last[1] && p[0] - last[1] - 1 <= RANGE_GAP) g.push(p); else groups.push([p]);
  }
  const boundary = "rssd" + crypto.randomUUID().replace(/-/g, "");
  const enc = new TextEncoder(), type = head.httpMetadata?.contentType || typeOf(rel);
  const { readable, writable } = new TransformStream();
  (async () => {
    const w = writable.getWriter();
    try {
      for (const g of groups) {
        const from = g[0][0], to = g[g.length - 1][1];
        const obj = await bucket.get(key, { range: { offset: from, length: to - from + 1 } });
        const rd = obj.body.getReader();
        let buf = new Uint8Array(0), at = from; // buf holds the bytes from offset `at` read but not yet used
        // Passes on (or with skip, drops) the next n bytes of the group's read.
        const take = async (n, skip) => {
          while (n > 0) {
            if (!buf.length) { const r = await rd.read(); if (r.done) throw new Error("short read from R2"); buf = r.value; }
            const k = Math.min(n, buf.length);
            if (!skip) await w.write(buf.subarray(0, k));
            buf = buf.subarray(k); at += k; n -= k;
          }
        };
        for (const [start, end] of g) {
          await take(start - at, true);
          await w.write(enc.encode(`\r\n--${boundary}\r\nContent-Type: ${type}\r\nContent-Range: bytes ${start}-${end}/${size}\r\n\r\n`));
          await take(end - start + 1, false);
        }
        rd.cancel().catch(() => {});
      }
      await w.write(enc.encode(`\r\n--${boundary}--\r\n`));
      await w.close();
    } catch (e) { await w.abort(e).catch(() => {}); }
  })();
  return new Response(readable, { status: 206, headers: { "content-type": `multipart/byteranges; boundary=${boundary}`,
    "cache-control": cacheOf(rel), etag: head.httpEtag, "access-control-allow-origin": "*" } });
}
