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
ok(JSON.stringify(tools) === JSON.stringify(["delete", "list_files", "make_folder", "move", "read_file", "safe_write_file", "search", "write_file"]), "tools/list has the 8 tools", tools.join(","));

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

// ---- Wrong key: refused with HTTP 401 invalid_token before any tool runs (as the MCP authorization spec requires).
const bad = new Client({ name: "bad", version: "1" });
try {
  await bad.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), { requestInit: { headers: { Authorization: "Bearer wrong" } } }));
  ok(false, "a wrong key is refused", "connected");
} catch (e) { ok(/invalid_token|401/.test(String(e)), "a wrong key is refused with 401 invalid_token", String(e).slice(0, 120)); }

await client.close();
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
