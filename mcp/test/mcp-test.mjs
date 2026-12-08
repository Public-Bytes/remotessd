// A person and an agent sharing a file over MCP, plus a basic check of every MCP tool. Uses the official MCP client
// library (no AI model). Needs: REMOTESSD_URL, REMOTESSD_KEY, MCP_URL, and the CLI at ../../cli.
//   node test/mcp-test.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { MCP_URL, REMOTESSD_KEY } = process.env;
const CLI = new URL("../../cli/remotessd.mjs", import.meta.url).pathname;
const cli = (...a) => execFileSync("node", [CLI, ...a], { encoding: "utf8" });
let failed = 0;
const ok = (cond, name, extra = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? "  " + extra : ""}`); if (!cond) failed++; };

const client = new Client({ name: "remotessd-test", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), { requestInit: { headers: { Authorization: `Bearer ${REMOTESSD_KEY}` } } }));
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  return { text: r.content.map((c) => c.text).join(""), isError: !!r.isError };
};

const tools = (await client.listTools()).tools.map((t) => t.name).sort();
ok(JSON.stringify(tools) === JSON.stringify(["add_team_members", "check_access_request", "clone_repository", "clone_status", "delete", "download_link", "empty_deleted", "extract_archive", "list_deleted", "list_files", "list_versions", "make_folder", "move", "read_file", "read_version",
  "request_access", "restore_version", "safe_write_file", "search", "undelete_file", "upload_link", "whoami", "write_file"]), "tools/list has the 22 tools", tools.join(","));
const listed = (await client.listTools()).tools;
ok(listed.every((t) => t.title && ["readOnlyHint", "destructiveHint", "openWorldHint"].every((h) => typeof t.annotations?.[h] === "boolean")),
  "every tool has a title and explicit readOnlyHint, destructiveHint and openWorldHint (ChatGPT directory review)");
ok(["list_versions", "read_version", "list_deleted"].every((n) => listed.find((t) => t.name === n).annotations?.readOnlyHint), "history list/read tools are read-only");

// ---- whoami: the key's permissions, never an internal drive identifier.
const me = await call("whoami", {});
const meJson = JSON.parse(me.text);
ok(JSON.stringify(Object.keys(meJson).sort()) === JSON.stringify(["expires", "folder", "read_only"]) &&
  typeof meJson.folder === "string" && typeof meJson.read_only === "boolean" &&
  (meJson.expires === null || typeof meJson.expires === "string"), "whoami reports only folder, read_only and expires");
ok(listed.find((t) => t.name === "whoami").annotations?.readOnlyHint, "whoami is read-only");

// ---- The person writes notes.md (here through the CLI); an agent reads it over MCP and adds a line.
const dir = "/mcptest-" + Date.now();
const original = "# Notes\n\nWritten by the person on their computer.\nUnicode check: naïve café ✓\n";
const tmp = mkdtempSync(join(tmpdir(), "rssd-"));
writeFileSync(join(tmp, "notes.md"), original);
cli("cp", join(tmp, "notes.md"), `:${dir}/notes.md`);

const r1 = await call("read_file", { path: `${dir}/notes.md` });
const [head, body] = r1.text.split("\n---\n");
ok(!r1.isError && body === original, "agent reads exactly what was written", head);
const version = Number(head.match(/version (\d+)/)[1]);
const added = "- Line added by the agent over MCP\n";
const w = await call("safe_write_file", { path: `${dir}/notes.md`, content: body + added, expected_version: version });
ok(!w.isError, "agent appends a line with safe_write_file", w.text);
const back = cli("cat", `${dir}/notes.md`);
ok(back === original + added, "the added line shows up for the person (CLI cat)");

// ---- Safe write conflict and retry, as a tool user would see it.
const stale = await call("safe_write_file", { path: `${dir}/notes.md`, content: "stale", expected_version: version });
ok(stale.isError && /conflict/.test(stale.text) && /version 2/.test(stale.text), "safe_write_file refuses a stale version", stale.text.slice(0, 80));
const create0 = await call("safe_write_file", { path: `${dir}/notes.md`, content: "x", expected_version: 0 });
ok(create0.isError && /already exists/.test(create0.text), "safe_write_file with 0 refuses an existing file");

// ---- Every other tool.
const mk = await call("make_folder", { path: `${dir}/a/b` });
ok(!mk.isError, "make_folder creates nested folders");
ok(!(await call("make_folder", { path: `${dir}/a/b` })).isError, "make_folder accepts an existing folder");
const wf = await call("write_file", { path: `${dir}/a/b/data.txt`, content: "alpha\nneedle-in-haystack here\n" });
ok(!wf.isError && /version 1/.test(wf.text), "write_file creates a file", wf.text);
const bin = await call("write_file", { path: `${dir}/a/bin.dat`, content: Buffer.from([0, 255, 1, 2]).toString("base64"), encoding: "base64" });
ok(!bin.isError, "write_file with base64");
const rb = await call("read_file", { path: `${dir}/a/bin.dat` });
ok(/encoding base64/.test(rb.text) && rb.text.endsWith("AP8BAg=="), "read_file returns binary as base64");
const part = await call("read_file", { path: `${dir}/a/b/data.txt`, offset: 6, length: 6 });
ok(part.text.endsWith("needle") && /call again with offset 12/.test(part.text), "read_file with offset and length");
const ls = await call("list_files", { path: `${dir}/a` });
ok(/folder.*\/a\/b\//.test(ls.text) && /bin\.dat/.test(ls.text), "list_files lists a folder");
const s1 = await call("search", { query: "NEEDLE", path: dir });
ok(/data\.txt/.test(s1.text) && /2: needle-in-haystack/.test(s1.text), "search finds text inside a file (case-insensitive)");
const s2 = await call("search", { query: "notes", path: dir, in: "name" });
ok(/notes\.md/.test(s2.text) && !/data\.txt/.test(s2.text), "search by name");
const s3 = await call("search", { query: "zzz-not-there", path: dir });
ok(/No matches/.test(s3.text), "search with no match");
const mv = await call("move", { from: `${dir}/a/b`, to: `${dir}/c` });
ok(!mv.isError && /2 entries/.test(mv.text), "move renames a folder with its contents", mv.text);
ok(!(await call("read_file", { path: `${dir}/c/data.txt` })).isError, "moved file readable at new path");
const ne = await call("delete", { path: `${dir}/c` });
ok(ne.isError && /not empty/.test(ne.text), "delete refuses a non-empty folder");
ok(!(await call("delete", { path: `${dir}/c/data.txt` })).isError, "delete removes a file");
ok(!(await call("delete", { path: `${dir}/c` })).isError, "delete removes an empty folder");
const gone = await call("read_file", { path: `${dir}/c/data.txt` });
ok(gone.isError && /ENOENT/.test(gone.text), "read_file of a deleted file says not found");

// ---- History: versions, old reads, restore, delete and undelete.
const h = `${dir}/hist.txt`;
for (const t of ["one", "two", "three"]) await call("write_file", { path: h, content: t });
const lv = await call("list_versions", { path: h });
const vid1 = Number((lv.text.match(/^(\d+)\tv1\t/m) || [])[1]);
ok(!lv.isError && /now at version 3/.test(lv.text) && /\tv2\t/.test(lv.text) && vid1 > 0, "list_versions lists the older versions", lv.text.split("\n")[0]);
const rv = await call("read_version", { path: h, version: 2 });
ok(!rv.isError && rv.text.endsWith("\n---\ntwo") && /version 2/.test(rv.text), "read_version by version number");
const rv2 = await call("read_version", { path: h, vid: vid1 });
ok(!rv2.isError && rv2.text.endsWith("\n---\none"), "read_version by vid");
ok((await call("read_version", { path: h, version: 99 })).isError, "read_version of a missing version fails");
ok((await call("read_version", { path: h })).isError, "read_version needs vid or version");
const rsStale = await call("restore_version", { path: h, vid: vid1, expected_version: 2 });
ok(rsStale.isError && /conflict/.test(rsStale.text), "restore_version refuses a stale expected_version");
const rs = await call("restore_version", { path: h, vid: vid1, expected_version: 3 });
ok(!rs.isError && /version 4/.test(rs.text), "restore_version saves the old content as a new version", rs.text);
ok(cli("cat", h) === "one", "restored content shows up for the person");
ok(/restore/.test((await call("list_versions", { path: h })).text.split("\n")[0]), "list_versions marks the restore");
ok((await call("undelete_file", { path: h })).isError, "undelete_file refuses an existing file");
await call("delete", { path: h });
const ld = await call("list_deleted", { path: dir });
ok(!ld.isError && ld.text.includes(`\t${h}`), "list_deleted lists the deleted file");
ok(/deleted now/.test((await call("list_versions", { path: h })).text), "list_versions of a deleted file");
const ud = await call("undelete_file", { path: h });
ok(!ud.isError && cli("cat", h) === "one", "undelete_file brings the file back", ud.text);
ok((await call("undelete_file", { path: `${dir}/never.txt` })).isError, "undelete_file with nothing to bring back fails");
await call("delete", { path: h });
const ed = await call("empty_deleted", { path: h });
ok(!ed.isError && /Permanently removed \d+ saved version/.test(ed.text), "empty_deleted removes a deleted file's history", ed.text);
ok(!(await call("list_deleted", { path: dir })).text.includes(`\t${h}`) && (await call("undelete_file", { path: h })).isError, "the emptied file can't be brought back");

// ---- Server-side clone (CLONE_REPO, default a one-file repository).
const repo = process.env.CLONE_REPO || "https://github.com/octocat/Hello-World";
const cdir = `${dir}/clone`;
const cl = await call("clone_repository", { url: repo, path: cdir });
ok(!cl.isError && /^Cloned .* \d+ files, commit [0-9a-f]{40}/.test(cl.text) && !/\.\d+ operations/.test(cl.text), "clone_repository clones on the server", cl.text);
ok(cli("cat", `${cdir}/.git/HEAD`).startsWith("ref: refs/heads/"), "the clone has .git/HEAD");
ok((await call("clone_repository", { url: repo, path: cdir })).isError, "clone_repository refuses a folder that isn't empty");
const cs = await call("clone_status", {});
ok(!cs.isError && cs.text.includes(cdir) && /\tdone\t/.test(cs.text), "clone_status lists the job", cs.text.split("\n")[0]);

// ---- Wrong key: refused with HTTP 401 invalid_token before any tool runs (as the MCP authorization spec requires).
const bad = new Client({ name: "bad", version: "1" });
try {
  await bad.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), { requestInit: { headers: { Authorization: "Bearer wrong" } } }));
  ok(false, "a wrong key is refused", "connected");
} catch (e) { ok(/invalid_token|401/.test(String(e)), "a wrong key is refused with 401 invalid_token", String(e).slice(0, 120)); }

// ---- Refusals carry a JSON-RPC error with a reason, a request id and a docs link; the OAuth challenge stays.
const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
async function refused(auth) {
  const r = await fetch(MCP_URL, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(init) });
  return { status: r.status, wa: r.headers.get("www-authenticate") || "", b: await r.json().catch(() => null) };
}
for (const [auth, reason] of [[null, "missing_credentials"], ["Bearer wrong", "invalid_key"], ["Bearer rssd_00000000000000000000_" + "A".repeat(43), "invalid_key"]]) {
  const r = await refused(auth);
  const d = r.b?.error?.data || {};
  ok(r.status === 401 && /resource_metadata="/.test(r.wa) && d.reason === reason && d.request_id && /^https:\/\//.test(d.docs),
    `${auth ? auth.slice(0, 16) : "no credential"}: 401 with WWW-Authenticate and JSON reason ${reason}`, JSON.stringify(r.b));
}

await client.close();
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
