// Offline checks of the upload_link and download_link tools: they ask the drive Worker (a stub here that keeps
// tickets like the real one) for a ticket, and the URL and curl command they answer with can be used as given.
//   node --import ./test/workers-stub.mjs test/test-upload-link.mjs
import assert from "node:assert/strict";

function memoryKV() {
  const m = new Map();
  return {
    async get(k, o) { const v = m.get(k); if (v == null) return null; return (o === "json" || o?.type === "json") ? JSON.parse(v) : v; },
    async put(k, v) { m.set(k, typeof v === "string" ? v : JSON.stringify(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix = "" } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
  };
}
const files = new Map(), tickets = new Map(), extracts = [];
let readOnly = false, folder = "/";
const DRIVE = { async fetch(req) {
  const u = new URL(req.url), p = u.pathname;
  if (p === "/api/me") return Response.json({ ok: true, drive: "d_test", key: { folder, readOnly } });
  if (p === "/api/config") return Response.json({ signInWith: {} });
  if (p === "/api/upload-links" || p === "/api/links") {
    const b = await req.json(), up = p === "/api/upload-links";
    if (up && readOnly) return Response.json({ errno: "EROFS", error: "this key is read-only" }, { status: 403 });
    const t = "rssd_d_test_" + tickets.size;
    tickets.set(t, { path: b.path, ifVersion: b.ifVersion });
    const url = up ? `https://app.example.test/d/-/upload?ticket=${t}` : `https://app.example.test/d/-/read?path=${encodeURIComponent(b.path)}&dl=1&ticket=${t}`;
    return Response.json({ url, path: b.path, drive: "d_test", expires: Date.now() + 900_000 });
  }
  if (p === "/d/-/extract" && req.method === "POST") { // a job that is done at the first look
    extracts.push(Object.fromEntries(u.searchParams));
    return u.searchParams.get("to") === "/full" ? Response.json({ errno: "ENOTEMPTY" }, { status: 409 }) : Response.json({ job: "j1", kind: "extract", state: "done", path: u.searchParams.get("to"), files: 3, skipped: 1, ms: 1500, ops: 42 }, { status: 202 });
  }
  return Response.json({ errno: "ENOENT" }, { status: 404 });
} };
const e = { OAUTH_KV: memoryKV(), DRIVE, DEFAULT_DRIVE: "-", PUBLIC_URL: "https://mcp.example.test" };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const { default: worker } = await import("../src/index.js");
const key = "rssd_" + "0".repeat(20) + "_" + "A".repeat(43);
let id = 0;
const tool = async (name, args) => {
  const res = await worker.fetch(new Request("https://mcp.example.test/mcp", { method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) }), e, ctx);
  assert.equal(res.status, 200);
  return (await res.json()).result;
};
let n = 0;
const pass = (m) => { n++; console.log("PASS " + m); };

{
  const r = await tool("upload_link", { path: "/img/a.png", if_version: 3 });
  const t = r.content[0].text;
  const url = t.match(/^URL: (\S+)$/m)[1];
  assert.match(t, /Run: curl -fsS -T FILE "https:\/\/app\.example\.test\/d\/-\/upload\?ticket=rssd_/);
  assert.match(t, /expires at 20\d\d-/);
  assert.match(t, /allow app\.remotessd\.com/);
  assert.deepEqual(tickets.get(new URL(url).searchParams.get("ticket")), { path: "/img/a.png", ifVersion: 3 });
  pass("upload_link answers with a URL for the ticket, the curl command, the expiry and the network advice");
  assert.doesNotMatch(t, /split -b/);
  const big = (await tool("upload_link", { path: "/v/big.bin", size_bytes: 250e6 })).content[0].text;
  assert.match(big, /split -b 4194304/);
  assert.match(big, /op=chunk/);
  assert.match(big, /op=commit/);
  assert.match(big, /d_test\/c\/\$h/);
  pass("a file over 90 MB gets the split, curl and sha256sum recipe");
  readOnly = true;
  const ro = await tool("upload_link", { path: "/x" });
  assert.equal(ro.isError, true);
  assert.match(ro.content[0].text, /read-only/);
  pass("a read-only connection gets the refusal as a tool error");
  const d = (await tool("download_link", { path: "/img/a.png" })).content[0].text;
  assert.match(d, /Run: curl -fsS -o FILE "https:\/\/app\.example\.test\/d\/-\/read\?path=%2Fimg%2Fa\.png&dl=1&ticket=/);
  pass("download_link answers with a URL and a curl command");
  const { tools } = await (await worker.fetch(new Request("https://mcp.example.test/mcp", { method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} }) }), e, ctx)).json().then((j) => j.result);
  assert.match(tools.find((x) => x.name === "write_file").description, /upload_link/);
  assert.match(tools.find((x) => x.name === "upload_link").description, /binary or large file/);
  pass("write_file points to upload_link, and upload_link says when to use it");
  assert.match(tools.find((x) => x.name === "upload_link").description, /extract_archive/);
  assert.match(tools.find((x) => x.name === "extract_archive").description, /\.zip, \.tar, \.tar\.gz/);
  const x = await tool("extract_archive", { path: "/up/site.zip", to: "/site", merge: true, delete_archive: true });
  assert.deepEqual(extracts[0], { path: "/up/site.zip", to: "/site", merge: "1", delete_archive: "1" });
  assert.match(x.content[0].text, /Unpacked the archive into \/site: 3 files, in 1\.5 s \(42 operations\)\. 1 entries were skipped/);
  const full = await tool("extract_archive", { path: "/up/site.zip", to: "/full" });
  assert.equal(full.isError, true);
  assert.match(full.content[0].text, /merge: true/);
  pass("extract_archive passes its arguments, reports the finished job, and tells how to unpack into a folder that has files");
}
console.log(`ALL PASSED (${n} checks)`);
