// Security regression tests against a drive Worker deployed in dev mode (wrangler.dev.jsonc).
// Usage: BASE=https://... TEST_KEY=... DEV_KEY=<dev x-key> node worker/test/test-security.mjs
// Checks: a folder-limited key can't learn other files' names or bytes (pack references, tree paging),
// new paths can't hold "." or ".." names, a file read in a browser can't run as a page on the app's origin,
// and clone URLs and git names are checked. The git-name checks also run without BASE.
import { badName, goodBranch } from "../src/gitnames.js";

let fails = 0;
const ok = (c, m, extra) => { console.log(`${c ? "ok  " : "FAIL"} ${m}${extra !== undefined && !c ? "  " + JSON.stringify(extra) : ""}`); if (!c) fails++; };

for (const n of [".git", ".GIT", ".git.", ".git ", "GIT~1", ".g‌it", "..", ".", "", "a/b", "a\0b", "a\\b"]) ok(badName(n), `git name ${JSON.stringify(n)} is refused`);
for (const n of [".gitignore", ".github", "git", "a.git", "README.md", ".gitmodules"]) ok(!badName(n), `git name ${n} is accepted`);
for (const b of ["main", "feature/x", "v1.0"]) ok(goodBranch(b), `branch ${b} is accepted`);
for (const b of ["main\n[core]\n\tfsmonitor=x", "../../x", "a..b", "-x", "/x", "x/", "a b", 'a"b', "x.lock"]) ok(!goodBranch(b), `branch ${JSON.stringify(b)} is refused`);

const { BASE, TEST_KEY, DEV_KEY } = process.env;
if (!BASE) { console.log(fails ? `${fails} FAILED` : "all passed (unit only; set BASE for the deployed tests)"); process.exit(fails ? 1 : 0); }

async function http(method, path, { key, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (key) h.authorization = "Bearer " + key;
  if (body !== undefined && !raw) h["content-type"] = "application/json";
  const r = await fetch(BASE + path, { method, headers: h, body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined });
  const b = Buffer.from(await r.arrayBuffer());
  let j = null; try { j = JSON.parse(b.toString()); } catch {}
  return { status: r.status, j, b, h: r.headers, meta: JSON.parse(r.headers.get("x-meta") || "{}") };
}
const d = (key, op, q = {}, init = {}) => http(init.method || "GET", `/d/-/${op}?` + new URLSearchParams(q), { key, ...init });
const write = (key, path, data) => d(key, "write", { path }, { method: "POST", body: data, raw: true });

const run = Date.now().toString(36);
const link = await http("POST", "/api/auth/request", { body: { email: `sec-${run}@example.com` }, headers: { "x-test-key": TEST_KEY } });
const token = new URL(link.j.testLink).searchParams.get("token");
const S = (await http("POST", "/api/auth/verify", { body: { token } })).j;
ok(!!S.session, "signed in a fresh account");
const A = S.session, drive = S.drive;
const K = (await http("POST", "/api/keys", { key: A, body: { name: "scoped", folder: "/in" } })).j.key;
ok(!!K, "created a key limited to /in");

// --- pack references: old versions of /in and /out end up in one R2 pack ---
await write(A, "/in/a.txt", "inside v1\n");
await write(A, "/out/secret.txt", "TOP-SECRET-" + run + "\n");
await write(A, "/in/a.txt", "inside v2\n");
await write(A, "/out/secret.txt", "replaced\n");
// Packing on demand needs a dev deployment's x-key; elsewhere the scoped-key checks below still run.
if (DEV_KEY) {
  const c = await http("GET", `/d/${drive}/cleanup`, { headers: { "x-key": DEV_KEY } });
  ok(c.status === 200, "dev cleanup packed old versions", c.j);
  const full = await d(A, "read", { path: "/in/a.txt", version: 1 });
  ok(full.status === 200 && !!full.meta.pack, "the old version is packed (a whole-drive session sees its pack)", full.meta);
} else console.log("skip packing old versions (no DEV_KEY)");
const mine = await d(K, "read", { path: "/in/a.txt", version: 1 });
ok(mine.status === 200 && mine.b.toString() === "inside v1\n", "the scoped key reads its own old version");
ok(!mine.meta.pack, "the scoped key is not told the pack's name", mine.meta);
const leak = mine.meta.pack ? await d(K, "chunk", { k: mine.meta.pack }) : null;
ok(!leak || !leak.b.toString().includes("TOP-SECRET"), "the scoped key can't read another folder's bytes from the pack");

// --- tree paging from the top must not reveal paths outside /in ---
await write(A, "/aaa/zz-hidden-name.txt", "x");
const seen = new Set();
let after = null;
for (let i = 0; i < 20; i++) {
  const t = await d(K, "tree", { path: "/", limit: 1, ...(after ? { after: JSON.stringify(after) } : {}) });
  if (t.status !== 200) { ok(false, "tree from / with the scoped key", t.j); break; }
  for (const e of t.j.entries) seen.add(e.path);
  if (t.j.next) seen.add(t.j.next.join(" "));
  if (!t.j.next) break;
  after = t.j.next;
}
ok(![...seen].some((p) => /out|aaa|hidden/.test(p)), "tree paging shows only the way down to /in", [...seen]);
ok(seen.has("/in") && seen.has("/in/a.txt"), "tree paging still finds /in and its files", [...seen]);

// --- no "." or ".." names ---
for (const p of ["/in/../x.txt", "/in/./x.txt", "/in/x/.."]) ok((await write(K, p, "x")).status === 400, `write to ${p} is refused`);
ok((await d(K, "mkdir", { path: "/in/.." }, { method: "POST" })).status === 400, "mkdir /in/.. is refused");
ok((await d(K, "mv", { path: "/in/a.txt", to: "/in/../a.txt" }, { method: "POST" })).status === 400, "mv to a .. path is refused");
const hdr = Buffer.from(JSON.stringify({ items: [{ op: "mkdir", path: "/in/ok" }, { op: "mkdir", path: "/in/../bad" }] }));
const len = Buffer.alloc(4); len.writeUInt32BE(hdr.length);
const bt = await d(K, "batch", {}, { method: "POST", body: Buffer.concat([len, hdr]), raw: true });
ok(bt.status === 200 && bt.j.results[0].status === 200 && bt.j.results[1].status === 400, "a batch item with .. is refused, others go through", bt.j);

// --- a file opened in a browser never runs as a page on the app origin ---
await write(A, "/in/x.html", "<script>alert(document.domain)</script>");
const page = await http("GET", `/d/-/read?path=${encodeURIComponent("/in/x.html")}&key=${K}`);
ok(page.status === 200 && page.h.get("content-type") === "application/octet-stream", "read answers as octet-stream", page.h.get("content-type"));
ok(page.h.get("x-content-type-options") === "nosniff", "read answers with nosniff");
ok(/sandbox/.test(page.h.get("content-security-policy") || ""), "read answers with a sandbox CSP", page.h.get("content-security-policy"));

// --- clone URLs ---
for (const url of ["https://127.0.0.1/x.git", "https://1.2.3.4/x.git", "https://git.internal/x.git", "http://example.com/x.git"]) {
  const r = await d(A, "clone", {}, { method: "POST", body: JSON.stringify({ url, path: "/c-" + run }) });
  ok(r.status === 400, `clone from ${url} is refused`, r.j);
}
const dots = await d(A, "clone", {}, { method: "POST", body: JSON.stringify({ url: "https://github.com/octocat/Hello-World", path: "/in/../c" }) });
ok(dots.status === 400, "clone into a .. path is refused", dots.j);

await http("POST", "/api/auth/logout", { key: A });
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
