// The /releases route (src/releases.js) against an in-memory stand-in for an R2 bucket; runs locally:
//   node worker/test/test-releases.mjs
import { releases } from "../src/releases.js";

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

// Parses a multipart/byteranges answer into [[start, end, bytes], ...] in the order sent.
const partsOf = async (r) => {
  const bd = r.headers.get("content-type").split("boundary=")[1], b = new Uint8Array(await r.arrayBuffer()), t = new TextDecoder("latin1").decode(b);
  const out = [];
  for (let i = t.indexOf(`--${bd}\r\n`); i >= 0;) {
    const h = t.indexOf("\r\n\r\n", i), m = /Content-Range: bytes (\d+)-(\d+)\//.exec(t.slice(i, h));
    const s = Number(m[1]), e = Number(m[2]), at = h + 4;
    out.push([s, e, b.subarray(at, at + e - s + 1)]);
    i = t.indexOf(`--${bd}`, at + e - s + 1);
    if (t.startsWith(`--${bd}--`, i)) break;
  }
  return out;
};
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const big = new Uint8Array(4 << 20).map((_, i) => (i * 7 + (i >> 9)) & 255);
const huge = new Uint8Array(70 << 20);
const C = bucket({ "releases/big": big, "releases/huge": huge });
const getC = (path, range) => { const u = new URL("https://app.example.com" + path); return releases(new Request(u, { headers: { range } }), { RELEASES: C }, u); };
const ask = (list) => "bytes=" + list.map(([s, e]) => `${s}-${e}`).join(", ");
const check = async (list, name, reads, want = list) => {
  C.reads.n = 0;
  const r = await getC("/releases/big", ask(list));
  list = want;
  const got = r.status === 206 ? await partsOf(r) : [];
  const good = got.length === list.length && got.every(([s, e, b], i) => s === list[i][0] && e === list[i][1] && same(b, big.subarray(s, e + 1)));
  ok(r.status === 206 && good, `${name}: every part in order with the right bytes`, { status: r.status, parts: got.length });
  ok(C.reads.n === reads, `${name}: ${reads} bucket read(s)`, C.reads.n);
};
const near = Array.from({ length: 16 }, (_, i) => [i * 10, i * 10 + 4]);
await check(near, "16 ranges 5 bytes apart", 1);
const blocks = Array.from({ length: 256 }, (_, i) => [i * 12000, i * 12000 + 8191]); // differential-update-like blocks
await check(blocks, "256 block ranges with small gaps", 1);
await check([[0, 99], [200000, 200099], [400000, 400099]], "ranges 200 KB apart", 3);
await check([[0, 99], [100, 199], [200 + 65536, 300 + 65536]], "adjacent ranges and one exactly 64 KB after", 1);
await check([[0, 99], [201 + 65536, 300 + 65536]], "a range just over 64 KB after", 2);
await check([[5000, 5099], [0, 99], [100, 199]], "a range out of order starts a new read", 2);
await check([[1000, 1999], [1500, 2499]], "overlapping ranges are each served whole", 2);
await check([[(4 << 20) - 100, (4 << 20) + 500], [0, 9]], "a range past the end is clipped", 2, [[(4 << 20) - 100, (4 << 20) - 1], [0, 9]]);
C.reads.n = 0;
let r2 = await getC("/releases/big", ask(Array.from({ length: 513 }, (_, i) => [i * 10, i * 10 + 4])));
ok(r2.status === 400 && C.reads.n === 0, "513 ranges are refused before any read", { status: r2.status, reads: C.reads.n });
r2 = await getC("/releases/big", ask(Array.from({ length: 1000 }, (_, i) => [i * 10, i * 10 + 4])));
ok(r2.status === 400, "1000 ranges are refused", r2.status);
C.reads.n = 0;
r2 = await getC("/releases/huge", ask([[0, (40 << 20) - 1], [(40 << 20) + 10, (65 << 20)]]));
ok(r2.status === 400 && C.reads.n === 0, "more than 64 MB of ranges in one request is refused", { status: r2.status, reads: C.reads.n });
r2 = await getC("/releases/huge", ask([[0, (30 << 20) - 1], [(30 << 20) + 10, (60 << 20)]]));
ok(r2.status === 206 && (await partsOf(r2)).length === 2, "60 MB of ranges is served", r2.status);

console.log(`${fails} failed`);
process.exit(fails ? 1 : 0);
