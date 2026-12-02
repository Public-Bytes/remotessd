// The /releases route (src/releases.js) against an in-memory stand-in for an R2 bucket; runs locally:
//   node do-proto/test-releases.mjs
import { releases } from "./src/releases.js";

let fails = 0;
const ok = (c, name, extra) => { console.log(`${c ? "PASS" : "FAIL"} ${name}${c || extra === undefined ? "" : " " + JSON.stringify(extra)}`); if (!c) fails++; };

function bucket(objects) {
  const reads = { n: 0 };
  const obj = (key, body, range) => ({
    size: body.length, httpEtag: `"${key}"`, httpMetadata: {}, range,
    writeHttpMetadata() {}, body: new Blob([body]).stream(),
  });
  return {
    reads,
    async head(key) { const b = objects[key]; return b ? obj(key, b) : null; },
    async get(key, opts = {}) {
      reads.n++;
      const b = objects[key];
      if (!b) return null;
      const r = opts.range;
      if (r && typeof r.offset === "number") return obj(key, b.subarray(r.offset, r.offset + r.length), r);
      return obj(key, b);
    },
  };
}

const data = new TextEncoder().encode("0123456789".repeat(100));
const B = bucket({ "releases/mount/latest": new TextEncoder().encode("1.0.0\n"), "releases/desktop/linux/app.AppImage": data,
  "releases/desktop/linux/latest-linux.yml.sig": new TextEncoder().encode("sig\n"), "chunk-key": data, "secret/x": data });
const get = (path, env = {}, headers = {}, method = "GET") => {
  const u = new URL("https://app.example.com" + path);
  return releases(new Request(u, { method, headers }), { RELEASES: B, ...env }, u);
};

let r = await get("/releases/mount/latest");
ok(r.status === 200 && (await r.text()) === "1.0.0\n", "serves a file under the default prefix");
r = await get("/releases/mount/latest", { RELEASES_PREFIX: "" });
ok(r.status === 404, "an empty prefix serves nothing", r.status);
r = await get("/releases/x", { RELEASES_PREFIX: "secret" });
ok(r.status === 404, "a prefix not ending in / serves nothing", r.status);
r = await get("/releases/x", { RELEASES_PREFIX: "secret/" });
ok(r.status === 200, "a configured prefix is used", r.status);
for (const p of ["/releases/../chunk-key", "/releases/%2e%2e/chunk-key", "/releases/a//b", "/releases/%E0%A4%A", "/releases/a%5c..%5cchunk-key", "/releases/a%00"]) {
  r = await get(p);
  ok(r.status === 404, `refuses ${p}`, r.status);
}
r = await get("/releases/mount/latest", {}, {}, "POST");
ok(r.status === 405, "only GET and HEAD", r.status);
r = await get("/releases/desktop/linux/latest-linux.yml.sig");
ok(r.headers.get("cache-control") === "public, max-age=60", "a feed's signature is cached as briefly as the feed", r.headers.get("cache-control"));

const ranges = (n) => "bytes=" + Array.from({ length: n }, (_, i) => `${i * 10}-${i * 10 + 4}`).join(",");
B.reads.n = 0;
r = await get("/releases/desktop/linux/app.AppImage", {}, { range: ranges(16) });
const body = await r.text();
ok(r.status === 206 && r.headers.get("content-type").startsWith("multipart/byteranges") && (body.match(/Content-Range/g) || []).length === 16,
  "16 ranges in one request are served", r.status);
ok(B.reads.n === 16, "one bucket read per range", B.reads.n);
B.reads.n = 0;
r = await get("/releases/desktop/linux/app.AppImage", {}, { range: ranges(17) });
ok(r.status === 400 && B.reads.n === 0, "17 ranges are refused before any read", { status: r.status, reads: B.reads.n });
r = await get("/releases/desktop/linux/app.AppImage", {}, { range: ranges(1000) });
ok(r.status === 400, "1000 ranges are refused", r.status);

console.log(`${fails} failed`);
process.exit(fails ? 1 : 0);
