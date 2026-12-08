// remoteSSD remote MCP server (Streamable HTTP, stateless) as a Cloudflare Worker.
// Endpoint: POST https://<worker>/mcp            (the drive the key belongs to)
//           POST https://<worker>/mcp/<drive>    (same, naming the drive; for raw keys only)
// Two ways to sign in:
// - OAuth 2.1 (MCP authorization spec 2026-07-28), for claude.ai connectors and other OAuth clients:
//   protected resource metadata (RFC 9728), authorization server metadata (RFC 8414), dynamic client
//   registration (RFC 7591) and Client ID Metadata Documents, PKCE (S256). Built on
//   @cloudflare/workers-oauth-provider. Signing in creates a scoped agent key (see signin.js); the key is
//   stored encrypted in the grant, and every access token carries it to the drive.
// - A raw agent key (rssd_...) in `Authorization: Bearer`, for Claude Code, Cursor and scripts.
// Either way the drive checks the key on every call, so turning the key off cuts the connection off.
import { OAuthProvider, OAuthError } from "@cloudflare/workers-oauth-provider";
import { signin, driveApi } from "./signin.js";
import { unforward } from "../../worker/src/forwarded.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

const READ_MAX = 256 * 1024; // most bytes one read_file call returns
const LIST_MAX = 200; // most entries one list_files call returns
const WRITE_MAX = 10 * 1024 * 1024;

const SAFE_WRITE_HELP = `How to update a file that others may also change (the safe-write loop):
1. Call read_file. Note the "version" it reports.
2. Make your change to the text you read.
3. Call safe_write_file with the full new content and expected_version set to that version.
4. If it answers "conflict", someone saved the file after you read it. Your save was NOT applied. Go back to step 1: read the file again, apply your change to the NEW text, and retry. Repeat until it succeeds (normally one or two tries). Never reuse old content after a conflict, or you would erase the other writer's change.
Use expected_version 0 to create a file only if it does not exist yet.`;

function driveClient(env, drive, auth) {
  const base = env.DRIVE_URL || "https://drive";
  return async (op, params = {}, init = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
    const url = `${base}/d/${encodeURIComponent(drive)}/${op}?${qs}`;
    const req = new Request(url, { ...init, headers: { authorization: auth, "x-client": "mcp", ...(init.headers || {}) } });
    return env.DRIVE ? env.DRIVE.fetch(req) : fetch(req);
  };
}

const text = (s) => ({ content: [{ type: "text", text: s }] });
const fail = (s) => ({ content: [{ type: "text", text: s }], isError: true });
async function json(r) { const t = await r.text(); try { return JSON.parse(t); } catch { return { errno: "EIO", error: t.slice(0, 200) }; } }
function explain(status, b, path) {
  const e = b.errno || "";
  const m = {
    ENOENT: `Not found: ${path} (or its parent folder) does not exist.`,
    EEXIST: `${path} already exists.`,
    EISDIR: `${path} is a folder, not a file.`,
    ENOTDIR: `A part of ${path} is a file, not a folder.`,
    ENOTEMPTY: `Folder ${path} is not empty. Delete what is inside it first.`,
    EACCES: "Access refused: this connection's key does not allow it (it may be limited to one folder).",
    EROFS: "Refused: this connection is read-only.",
    EQUOTA: "The drive's request limit is reached. Try again later or ask the owner.",
  }[e];
  return `Error ${status}${e ? " " + e : ""}: ${m || b.error || "request failed"}`;
}

// Tool hints for MCP clients (ChatGPT's directory review requires all three, as explicit booleans, on every tool).
// openWorldHint is false for tools confined to the person's own drive, and true for the two that reach people or
// servers outside it: clone_repository fetches any public Git URL, and add_team_members invites any email address.
// destructiveHint is true for every write that can overwrite or remove content, even when history can undo it.
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const OVERWRITE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const ADD = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const ADD_OPEN = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

function buildServer(call, limits = "", identity = null, api = null) {
  const server = new McpServer({ name: "remotessd", version: "0.1.0" }, {
    instructions: "remoteSSD is a shared drive that people and other agents use at the same time. Paths start with / (for example /notes.md). " + limits +
      "Use safe_write_file whenever you change a file someone else may also change, and follow its retry loop on a conflict. " + SAFE_WRITE_HELP,
  });
  const P = z.string().describe("Path on the drive, starting with /, for example /reports/q3.md");

  server.registerTool("whoami", {
    title: "Check this connection",
    description: "Shows what this connection's key reaches, without touching any file: the folder the key is limited to (\"/\" is the whole drive), whether it is read-only, and when it expires (null: never). Use it to check that the credential works before file operations.",
    annotations: READ,
  }, async () => text(JSON.stringify(identity)));

  server.registerTool("list_files", {
    title: "List a folder",
    description: `List the files and folders directly inside a folder on the shared drive. Returns one line per entry: type (file/folder/link), size in bytes, version, last change time (UTC), and path. Use path "/" for the top of the drive. At most ${LIST_MAX} entries come back per call; when there are more, the answer ends with a cursor to pass in the next call.`,
    inputSchema: { path: P.default("/"), cursor: z.string().optional().describe("Continuation returned by the preceding page.") },
    annotations: READ,
  }, async ({ path, cursor }) => {
    const r = await call("list", { path, limit: LIST_MAX, cursor });
    const b = await json(r);
    if (!r.ok) return fail(explain(r.status, b, path));
    const kind = { f: "file", d: "folder", l: "link" };
    const lines = b.entries.sort((a, c) => a.path.localeCompare(c.path)).map((e) =>
      `${kind[e.kind] || e.kind}\t${e.size}\tv${e.version}\t${new Date(e.mtime).toISOString()}\t${e.path}${e.kind === "d" ? "/" : ""}`);
    return text(lines.length ? `${lines.length} entries in ${b.dir.path}\ntype\tsize\tversion\tmodified\tpath\n` + lines.join("\n") + (b.next ? `\nMore entries follow. Continue with cursor: ${b.next}` : "") : `${b.dir.path} is empty.`);
  });

  server.registerTool("read_file", {
    title: "Read a file",
    description: `Read a file from the shared drive. The first line of the answer gives the file's version and size; keep the version if you plan to change the file with safe_write_file. Text comes back as is. A file that is not valid UTF-8 text comes back as base64. At most ${READ_MAX} bytes come back per call: for a bigger file, pass offset and length to read it in parts.`,
    inputSchema: {
      path: P,
      offset: z.number().int().min(0).optional().describe("First byte to read. Default 0."),
      length: z.number().int().min(1).max(READ_MAX).optional().describe(`How many bytes to read. Default and maximum ${READ_MAX}.`),
    },
    annotations: READ,
  }, ({ path, offset = 0, length = READ_MAX }) => readPart(path, {}, offset, length));

  // Shared by read_file and read_version; sel picks an old version ({vid} or {version}).
  async function readPart(path, sel, offset, length) {
    const r = await call("read", { path, ...sel }, { headers: { range: `bytes=${offset}-${offset + length - 1}` } });
    if (r.status === 416) return text(`version unknown; offset ${offset} is at or past the end of ${path}.`);
    if (!r.ok) {
      const b = await json(r);
      return fail(r.status === 404 && (sel.vid != null || sel.version != null) ? `Not found: ${path} has no such version in its history. Call list_versions to see what is kept.` : explain(r.status, b, path));
    }
    const md = JSON.parse(r.headers.get("x-meta") || "{}");
    const buf = new Uint8Array(await r.arrayBuffer());
    let body, enc = "utf-8";
    try { body = new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { enc = "base64"; let bin = ""; for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode(...buf.subarray(i, i + 8192)); body = btoa(bin); }
    const end = offset + buf.length;
    const more = end < md.size ? ` Only bytes ${offset}-${end - 1} are shown; call again with offset ${end} for the rest.` : "";
    const old = md.vid != null ? ` | old version (vid ${md.vid})` : "";
    return text(`path ${md.path} | version ${md.version}${old} | size ${md.size} bytes | encoding ${enc}.${more}\n---\n${body}`);
  }

  const contentArgs = {
    content: z.string().describe("The complete new content of the file (it replaces the whole file)."),
    encoding: z.enum(["utf-8", "base64"]).default("utf-8").describe("utf-8 for text (default), base64 for binary data."),
  };
  const toBytes = (content, encoding) => encoding === "base64" ? Uint8Array.from(atob(content), (c) => c.charCodeAt(0)) : new TextEncoder().encode(content);

  server.registerTool("write_file", {
    title: "Write a file (last save wins)",
    description: "Create or replace a whole text file on the shared drive. For a binary file (an image, PDF, archive) or any large file, don't pass base64 here: call upload_link and upload it with curl from your sandbox. For many files, pack them into one .zip or .tar.gz, upload that with upload_link and call extract_archive. Missing parent folders are created. If someone else saved the file after you read it, their change is overwritten (the old version stays in the drive's history; see list_versions). To change a file that others may edit too, use safe_write_file instead.",
    inputSchema: { path: P, ...contentArgs },
    annotations: OVERWRITE,
  }, async ({ path, content, encoding }) => {
    const body = toBytes(content, encoding);
    if (body.length > WRITE_MAX) return fail(`Content is ${body.length} bytes; MCP writes are limited to ${WRITE_MAX}. Use the remotessd CLI or API for big files.`);
    const r = await call("write", { path }, { method: "POST", body });
    const b = await json(r);
    if (!r.ok) return fail(explain(r.status, b, path));
    return text(`Saved ${b.path}: version ${b.version}, ${b.size} bytes.`);
  });

  server.registerTool("safe_write_file", {
    title: "Write a file only if unchanged",
    description: "Replace a whole file ONLY IF nobody has saved it since you read it. Pass expected_version = the version read_file reported. If the file changed in the meantime, nothing is written and you get a conflict with the current version.\n" + SAFE_WRITE_HELP,
    inputSchema: {
      path: P, ...contentArgs,
      expected_version: z.number().int().min(0).describe("The version you read. 0 means: create the file only if it does not exist."),
    },
    annotations: OVERWRITE,
  }, async ({ path, content, encoding, expected_version }) => {
    const body = toBytes(content, encoding);
    if (body.length > WRITE_MAX) return fail(`Content is ${body.length} bytes; MCP writes are limited to ${WRITE_MAX}.`);
    const r = await call("write", { path, ifVersion: expected_version }, { method: "POST", body });
    const b = await json(r);
    if (r.status === 409) {
      return fail(expected_version === 0 && b.errno === "EEXIST"
        ? `conflict: ${path} already exists (version ${b.version}). Nothing was written. Read it with read_file and retry with that version.`
        : `conflict: ${path} is now at version ${b.version}, not ${expected_version}. Someone else saved it after you read it. Nothing was written. Call read_file again, apply your change to the new content, and call safe_write_file with expected_version ${b.version}.`);
    }
    if (!r.ok) return fail(explain(r.status, b, path));
    return text(`Saved ${b.path}: version ${b.version}, ${b.size} bytes.`);
  });

  const NETWORK = "If the command fails with a network or DNS error (for example \"Could not resolve host\"), the sandbox blocks this address: tell the person to allow app.remotessd.com in their AI app's network settings (claude.ai: code execution network access; Claude Code on the web: the environment's network access), then run the command again.";
  server.registerTool("upload_link", {
    title: "Get a link to upload a file with curl",
    description: "Use this for any binary or large file (an image, PDF, archive, video) instead of write_file with base64: you never type the bytes. It returns a one-time URL for exactly one path and a ready curl command. Run the command in your code sandbox where the file is; the file then lands on the drive like a normal save (versions, history and limits apply), and curl prints the path, version and size. The link works for one upload, lasts 15 minutes, and carries this connection's folder and read-only limits (a read-only connection gets no link). Any size works: for a file over 90 MB pass size_bytes and the answer gives a shell recipe that uploads it in parts. For a whole folder, upload one .zip or .tar.gz of it and call extract_archive, which unpacks it on the drive. " + NETWORK,
    inputSchema: {
      path: P.describe("Where the file goes on the drive, for example /images/logo.png"),
      if_version: z.number().int().min(0).optional().describe("Safe write: only save if the file is at this version (0: only if it does not exist yet). Otherwise the last save wins."),
      size_bytes: z.number().int().min(0).optional().describe("The file's size in bytes, if it is over 90 MB (for example from wc -c). Leave it out for smaller files."),
    },
    annotations: ADD,
  }, async ({ path, if_version, size_bytes }) => {
    if (!api) return fail("This connection can't make upload links.");
    const r = await api("POST", "/api/upload-links", { path, ifVersion: if_version });
    if (!r.ok) return fail(explain(r.status, r, path));
    const lines = [`Upload link for ${r.path}. It works for one upload and expires at ${new Date(r.expires).toISOString()}.`, `URL: ${r.url}`];
    if (size_bytes > 90e6) {
      lines.push("This file is over 90 MB, so upload it in 4 MB parts and then commit them. Run this in the sandbox, with FILE set to the file's path:",
        `FILE=/path/to/file; U="${r.url}"; D=/tmp/rssd-parts; mkdir -p $D && split -b 4194304 -d -a 6 "$FILE" $D/p. && L=""; for f in $D/p.*; do h=$(sha256sum "$f" | cut -d' ' -f1); n=$(wc -c < "$f" | tr -d ' '); curl -fsS -T "$f" "$U&op=chunk" >/dev/null || break; L="$L[\\"${r.drive}/c/$h\\",$n],"; done; curl -fsS -X POST "$U&op=commit" -H 'content-type: application/json' -d "{\\"size\\":$(wc -c < "$FILE" | tr -d ' '),\\"chunks\\":[${"${L%,}"}]}"; rm -rf $D`,
        "The link stays valid while parts keep arriving (each part restarts the 15 minutes). The last curl prints the path, version and size. If a part fails, run the command again.");
    } else lines.push(`Run: curl -fsS -T FILE "${r.url}"`, "Replace FILE with the file's path in your sandbox. For a file over 90 MB, call upload_link again with size_bytes.");
    lines.push(NETWORK);
    return text(lines.join("\n"));
  });

  server.registerTool("download_link", {
    title: "Get a link to download a file with curl",
    description: "Use this to read a binary or large file (any size) without it passing through you: it returns a one-time URL for one file and a ready curl command, which you run in your code sandbox. The link lasts 5 minutes and carries this connection's folder limit. Pass -C - to curl to resume an interrupted download. " + NETWORK,
    inputSchema: { path: P },
    annotations: READ,
  }, async ({ path }) => {
    if (!api) return fail("This connection can't make download links.");
    const r = await api("POST", "/api/links", { path });
    if (!r.ok) return fail(explain(r.status, r, path));
    return text(`Download link for ${path}. It expires at ${new Date(r.expires).toISOString()}.\nURL: ${r.url}\nRun: curl -fsS -o FILE "${r.url}"\nReplace FILE with where to save it in your sandbox. ${NETWORK}`);
  });

  server.registerTool("move", {
    title: "Move or rename",
    description: "Move or rename a file or a whole folder in one atomic step. If a file already exists at the destination, it is replaced (like mv). A folder can only replace an empty folder. The destination's parent folder must exist.",
    inputSchema: { from: P.describe("Current path"), to: P.describe("New path") },
    annotations: OVERWRITE,
  }, async ({ from, to }) => {
    const r = await call("mv", { path: from, to });
    const b = await json(r);
    if (!r.ok) return fail(explain(r.status, b, r.status === 404 ? `${from} or the folder of ${to}` : from));
    return text(`Moved ${from} to ${to} (${b.moved} entr${b.moved === 1 ? "y" : "ies"}).`);
  });

  server.registerTool("delete", {
    title: "Delete a file or empty folder",
    description: "Delete a file, a link, or an empty folder. Folders must be emptied first. Pass expected_version to delete a file only if it is still the version you read. Deleted files stay in history for 30 days: list_deleted finds them and undelete_file brings one back.",
    inputSchema: { path: P, expected_version: z.number().int().min(1).optional().describe("Only delete if the file is still at this version.") },
    annotations: OVERWRITE,
  }, async ({ path, expected_version }) => {
    let r = await call("rm", { path, ifVersion: expected_version });
    let b = await json(r);
    if (r.status === 400 && b.errno === "EISDIR") { r = await call("rmdir", { path }); b = await json(r); }
    if (r.status === 409 && b.errno === "ECONFLICT") return fail(`conflict: ${path} is now at version ${b.version}, not ${expected_version}. Nothing was deleted.`);
    if (!r.ok) return fail(explain(r.status, b, path));
    return text(`Deleted ${path}.`);
  });

  server.registerTool("make_folder", {
    title: "Create a folder",
    description: "Create a folder, including any missing parent folders (like mkdir -p). Succeeds if the folder already exists.",
    inputSchema: { path: P },
    annotations: ADD,
  }, async ({ path }) => {
    const parts = path.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
      const p = "/" + parts.slice(0, i).join("/");
      const r = await call("mkdir", { path: p });
      if (r.ok) continue;
      const b = await json(r);
      if (r.status === 409 && b.errno === "EEXIST") {
        const s = await json(await call("stat", { path: p }));
        if (s.kind === "d") continue;
        return fail(`${p} exists and is not a folder.`);
      }
      return fail(explain(r.status, b, p));
    }
    return text(`Folder ${path} is ready.`);
  });

  const jobLine = (j) => j.kind === "extract" ? (j.state === "done"
    ? `Unpacked the archive into ${j.path}: ${j.files} files, in ${(j.ms / 1000).toFixed(1)} s (${j.ops} operations).${j.skipped ? ` ${j.skipped} entries were skipped: links that point outside the folder, or kinds of file the drive can't hold.` : ""} The folder is on the drive now; list_files shows it.`
    : j.state === "failed" ? `Extract failed: ${j.error}`
    : `Extract job ${j.job} is ${j.state}${j.phase ? " (" + j.phase + ")" : ""}${j.filesDone ? `, ${j.filesDone} files so far` : ""}. Call clone_status with job "${j.job}" to follow it.`) : cloneLine(j);
  const cloneLine = (j) => j.state === "done"
    ? `Cloned ${j.url} into ${j.path}: ${j.files} files, commit ${j.commit}, in ${(j.ms / 1000).toFixed(1)} s (${j.ops} operations). It is a normal Git working tree with .git; file contents download when opened.`
    : j.state === "failed" ? `Clone failed: ${j.error}`
    : `Clone job ${j.job} is ${j.state}${j.phase ? " (" + j.phase + ")" : ""}${j.files ? `, ${j.filesDone || 0}/${j.files} files` : ""}. Call clone_status with job "${j.job}" to follow it.`;
  server.registerTool("clone_repository", {
    title: "Clone a Git repository",
    description: "Clone a Git repository (public https URL, or private with a token) into a folder of the shared drive. The clone runs on the drive's servers, so nothing is downloaded here: the files and a real .git folder appear in the drive at once, and git status, log, pull and commit work from any computer that mounts the drive. Waits up to about 50 seconds; a bigger repository keeps cloning in the background (follow it with clone_status). The folder must be new or empty.",
    inputSchema: {
      url: z.string().url().describe("https URL of the repository, for example https://github.com/owner/repo"),
      path: P.optional().describe("Folder to clone into. Default: /<repository name>."),
      ref: z.string().optional().describe("Branch, tag or commit id. Default: the repository's default branch."),
      depth: z.number().int().min(0).optional().describe("Commits of history to fetch. Default 1; 0 = full history."),
      token: z.string().optional().describe("Access token for a private repository. Used for this clone only and not stored after it."),
    },
    annotations: ADD_OPEN,
  }, async ({ url, path, ref, depth, token }) => {
    path = path || "/" + (url.replace(/\/+$/, "").split("/").pop() || "repo").replace(/\.git$/, "");
    const r = await call("clone", {}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url, path, ref, depth, token }) });
    let j = await json(r);
    if (!r.ok) return fail(explain(r.status, j, path));
    j = await follow(j);
    return j.state === "failed" ? fail(cloneLine(j)) : text(cloneLine(j));
  });

  // Waits up to about 50 seconds for a clone or extract job to end, then returns its last state.
  async function follow(j) {
    for (let t0 = Date.now(); j.state !== "done" && j.state !== "failed" && Date.now() - t0 < 50_000;) {
      await new Promise((res) => setTimeout(res, 2000));
      const s = await call("clone", { job: j.job });
      const b = await json(s);
      if (s.ok) j = b;
    }
    return j;
  }

  server.registerTool("extract_archive", {
    title: "Unpack an archive into a folder",
    description: "Unpack a .zip, .tar, .tar.gz or .tgz archive that is already on the drive into a folder, on the drive's servers, in one call. Use it to put a whole folder on the drive: in your sandbox pack the folder into one archive (zip -r site.zip site, or tar czf site.tgz site), upload that one file with upload_link, then call extract_archive with its path. A folder of hundreds of files takes three calls instead of hundreds. The format is detected from the file's contents, not its name. The folder tree appears all at once when the job ends. Waits up to about 50 seconds; a bigger archive keeps unpacking in the background (follow it with clone_status). The folder must be new or empty unless merge is true. Limits: 500,000 files, 64 MB per file, an archive up to 2 GB. An entry with an absolute path or a .. part makes the job fail and write nothing; links are kept only when they point inside the folder; device files are skipped.",
    inputSchema: {
      path: P.describe("The archive on the drive, for example /uploads/site.zip"),
      to: P.describe("The folder to unpack into, for example /site. Created if it doesn't exist."),
      merge: z.boolean().optional().describe("Unpack into a folder that already has files. Files that already exist are kept as they are, never overwritten. Default false: the folder must be new or empty."),
      delete_archive: z.boolean().optional().describe("Delete the archive when the unpack succeeds. It stays in the drive's history like any deleted file. Default false."),
    },
    annotations: OVERWRITE,
  }, async ({ path, to, merge, delete_archive }) => {
    const r = await call("extract", { path, to, merge: merge ? 1 : undefined, delete_archive: delete_archive ? 1 : undefined }, { method: "POST" });
    let j = await json(r);
    if (!r.ok) return fail(r.status === 409 && j.errno === "ENOTEMPTY" ? `Folder ${to} is not empty. Pass merge: true to unpack into it anyway (files that exist are kept), or choose another folder.` : explain(r.status, j, r.status === 404 ? path : to));
    j = await follow(j);
    return j.state === "failed" ? fail(jobLine(j)) : text(jobLine(j));
  });

  server.registerTool("clone_status", {
    title: "Follow a clone",
    description: "Report a job started with clone_repository or extract_archive: queued, running (with progress), done, or failed with the reason. Without a job id, lists the drive's recent clone and extract jobs.",
    inputSchema: { job: z.string().optional().describe("The job id clone_repository or extract_archive returned.") },
    annotations: READ,
  }, async ({ job }) => {
    const r = await call("clone", job ? { job } : {});
    const b = await json(r);
    if (!r.ok) return fail(explain(r.status, b, job || "/"));
    return text(job ? jobLine(b) : b.jobs.length ? b.jobs.map((j) => `${j.job}\t${j.state}\t${j.path}\t${j.url || "(extract)"}${j.error ? "\t" + j.error : ""}`).join("\n") : "No clone or extract jobs yet.");
  });

  server.registerTool("search", {
    title: "Search files",
    description: "Search names and UTF-8 file contents across your authorized folder. Returns paths and matching lines. Use regex for line-based RE2 patterns. Follow the cursor with the same query to finish a bounded scan.",
    inputSchema: {
      query: z.string().min(1).describe("Text to look for."),
      path: P.default("/").describe("Only search inside this folder. Default: the whole drive."),
      in: z.enum(["both", "name", "content"]).default("both").describe("Search names, contents, or both."),
      regex: z.boolean().optional().describe("Use a case-insensitive regular expression."),
      cursor: z.string().optional().describe("Continuation returned by the preceding page."),
      limit: z.number().int().min(1).max(200).default(50),
    },
    annotations: READ,
  }, async ({ query, path, in: where, limit, regex, cursor }) => {
    const r = await call("search", { q: query, path, in: where === "both" ? undefined : where, limit, regex: regex ? "1" : undefined, cursor });
    const b = await json(r);
    if (!r.ok) return fail(explain(r.status, b, path));
    if (!b.results.length && !b.truncated) return text(`No matches for "${query}" in ${path}.`);
    const out = b.results.map((x) => x.match === "name"
      ? `${x.path}${x.kind === "d" ? "/" : ""}  (name match, v${x.version}, ${x.size} bytes)`
      : `${x.path}  (v${x.version})\n` + x.lines.map((l) => `  ${l.line}: ${l.text}`).join("\n"));
    if (b.indexing && b.cursor) out.push("Indexing is in progress. Follow the cursor for remaining files.");
    if (b.partialReasons?.length) out.push("Partial coverage: " + b.partialReasons.join(", "));
    if (b.cursor) out.push("Continue this search with cursor: " + b.cursor);
    return text(`${b.results.length} match(es) on this page for "${query}"\n` + out.join("\n"));

  });

  const who = (v) => v.byName || v.by || "unknown";
  const when = (ms) => new Date(ms).toISOString();
  server.registerTool("list_versions", {
    title: "List a file's versions",
    description: "List the saved versions of a file, newest first, including deletes. The drive keeps each version for 30 days after it stops being current. Each line gives the vid (the id to pass to read_version or restore_version), the version number, when it was saved (UTC), size, which key saved it, and how: merge (the drive merged two saves made at the same time), restore (brought back from history) or deleted. Works for deleted files too.",
    inputSchema: {
      path: P,
      limit: z.number().int().min(1).max(200).optional().describe("Most versions to return."),
      before: z.number().int().min(1).optional().describe("Only versions older than this vid (to page through a long history)."),
    },
    annotations: READ,
  }, async ({ path, limit, before }) => {
    const r = await call("versions", { path, limit, before });
    const b = await json(r);
    if (!r.ok) return fail(explain(r.status, b, path));
    const c = b.current;
    const lines = b.versions.map((v) => `${v.vid}\tv${v.version}\t${when(v.saved)}\t${v.size}\t${who(v)}\t${v.deleted ? "deleted" : v.how || ""}`);
    return text((c ? `${b.path} is now at version ${c.version} (${c.size} bytes, saved ${when(c.saved ?? c.mtime)} by ${who(c)}${c.how ? ", " + c.how : ""}).` : `${b.path} is deleted now; restore_version or undelete_file brings it back.`) +
      (lines.length ? `\nOlder versions:\nvid\tversion\tsaved\tsize\tby\thow\n` + lines.join("\n") : "\nNo older versions are kept.") +
      (b.next != null ? `\nMore exist: call again with before ${b.next}.` : ""));
  });

  server.registerTool("read_version", {
    title: "Read an old version",
    description: `Read an old version of a file, picked by vid (from list_versions) or by version number. Answers like read_file: text as is, binary as base64, at most ${READ_MAX} bytes per call (use offset and length for more).`,
    inputSchema: {
      path: P,
      vid: z.number().int().min(1).optional().describe("The version's vid from list_versions."),
      version: z.number().int().min(1).optional().describe("The version number, if you don't have the vid."),
      offset: z.number().int().min(0).optional().describe("First byte to read. Default 0."),
      length: z.number().int().min(1).max(READ_MAX).optional().describe(`How many bytes to read. Default and maximum ${READ_MAX}.`),
    },
    annotations: READ,
  }, async ({ path, vid, version, offset = 0, length = READ_MAX }) => {
    if ((vid == null) === (version == null)) return fail("Pass exactly one of vid and version.");
    return readPart(path, vid != null ? { vid } : { version }, offset, length);
  });

  server.registerTool("restore_version", {
    title: "Restore an old version",
    description: "Make an old version (by vid from list_versions) the file's content again. It is saved as a new version, so nothing in the history is lost and the restore can itself be undone. Also brings back a deleted file. Pass expected_version to restore only if nobody saved the file since you looked.",
    inputSchema: {
      path: P,
      vid: z.number().int().min(1).describe("The version's vid from list_versions."),
      expected_version: z.number().int().min(1).optional().describe("Only restore if the file is still at this version."),
    },
    annotations: OVERWRITE,
  }, async ({ path, vid, expected_version }) => {
    const r = await call("revert", { path, vid, ifVersion: expected_version }, { method: "POST" });
    const b = await json(r);
    if (r.status === 409 && b.errno === "ECONFLICT") return fail(`conflict: ${path} is now at version ${b.version}, not ${expected_version}. Nothing was restored. Check list_versions and retry.`);
    if (r.status === 404) return fail(`Not found: ${path} has no version with vid ${vid}. Call list_versions to see what is kept.`);
    if (!r.ok) return fail(explain(r.status, b, path));
    return text(`Restored ${b.path} from vid ${vid}: it is now version ${b.version}, ${b.size} bytes.`);
  });

  server.registerTool("undelete_file", {
    title: "Bring back a deleted file",
    description: "Bring back a file deleted in the last 30 days, with the content it had when it was deleted. Fails if a file exists at that path now. Use list_deleted to find deleted files, or restore_version to bring one back with an older content.",
    inputSchema: { path: P },
    annotations: ADD,
  }, async ({ path }) => {
    const r = await call("undelete", { path }, { method: "POST" });
    const b = await json(r);
    if (r.status === 409) return fail(`${path} exists now, so there is nothing to undelete. Use list_versions and restore_version to go back to older content.`);
    if (r.status === 404) return fail(`Not found: no deleted file at ${path} in the last 30 days. Use list_deleted to see what can be brought back.`);
    if (!r.ok) return fail(explain(r.status, b, path));
    return text(`Brought back ${b.path}: version ${b.version}, ${b.size} bytes.`);
  });

  server.registerTool("list_deleted", {
    title: "List deleted files",
    description: "List files deleted in the last 30 days inside a folder (and its subfolders) that do not exist now, newest delete first: when, size, which key deleted it, and path. Bring one back with undelete_file.",
    inputSchema: { path: P.default("/").describe("Folder to look in. Default: the whole drive."), limit: z.number().int().min(1).max(500).optional().describe("Most files to return.") },
    annotations: READ,
  }, async ({ path, limit }) => {
    const r = await call("deleted", { path, limit });
    const b = await json(r);
    if (!r.ok) return fail(explain(r.status, b, path));
    if (!b.files.length) return text(`No deleted files in ${path} in the last 30 days.`);
    return text(`${b.files.length} deleted file(s) in ${path}:\ndeleted\tsize\tby\tlast version\tpath\n` +
      b.files.map((f) => `${when(f.deletedAt)}\t${f.size}\t${who(f)}\tv${f.version} (vid ${f.vid})\t${f.path}`).join("\n"));
  });

  server.registerTool("empty_deleted", {
    title: "Permanently delete recently deleted files",
    description: "Permanently remove the 30-day history of files that were deleted, so their space counts as free storage now. Pass a file or folder path, or / for every deleted file on the drive. This cannot be undone: undelete_file no longer brings them back. Files that exist now keep their history.",
    inputSchema: { path: P.describe("The deleted file or folder to empty, or / for the whole drive.") },
    annotations: OVERWRITE,
  }, async ({ path }) => {
    let removed = 0, freed = 0, b;
    do {
      const r = await call("emptydeleted", { path }, { method: "POST" });
      b = await json(r);
      if (!r.ok) return fail(explain(r.status, b, path));
      removed += b.removed; freed += b.freed;
    } while (b.more);
    return text(`Permanently removed ${removed} saved version(s) of deleted files in ${path}, freeing ${freed} bytes.`);
  });
  server.registerTool("request_access", {
    title: "Ask for access to more folders",
    description: "Ask the person for access beyond what this connection reaches now (see whoami), for example a folder they just made. They get an email with a link and a code, choose what to add, and approve; the folder is then added to this same connection, so you keep everything you reach now and keep using this connection. Show them the code that comes back, then call check_access_request every few seconds until it is approved or denied. Don't start a new sign-up or ask for a new key to get more access: a new key would replace this one and lose what it reaches.",
    inputSchema: { folder: z.string().optional().describe("The folder to ask for, for example /projects/site. Leave it out to let the person choose (they may also give the whole drive).") },
    annotations: ADD,
  }, async ({ folder }) => {
    if (!api) return fail("This connection can't ask for more access.");
    const r = await api("POST", "/api/join/widen", folder ? { folder } : {});
    if (!r.ok) return fail(`Error ${r.status}${r.errno ? " " + r.errno : ""}: ${r.error || "request failed"}`);
    return text([`Asked. Tell the person: check your email for a remoteSSD message, open its link, check that it shows the code ${r.code}, choose what to add and approve.`,
      `Then call check_access_request with join_id ${r.join_id} and poll_secret ${r.poll_secret}, every ${r.interval} seconds, for up to ${Math.round(r.expires_in / 60)} minutes.`].join("\n"));
  });

  server.registerTool("check_access_request", {
    title: "Check an access request",
    description: "Checks a request made with request_access. Answers pending (ask again in a few seconds), approved (this connection now also reaches what was added; call whoami to see all of it), denied or expired.",
    inputSchema: { join_id: z.string(), poll_secret: z.string() },
    annotations: READ,
  }, async ({ join_id, poll_secret }) => {
    if (!api) return fail("This connection can't check access requests.");
    const r = await api("POST", "/api/join/poll", { join_id, poll_secret });
    if (r.status === "pending") return text(`Still waiting for the person to approve. Ask again in ${r.interval || 5} seconds.`);
    if (r.status === "approved") return text(`Approved: this connection now also reaches ${r.added === "/" ? "the whole drive" : r.added}${r.read_only ? " (read-only)" : ""}, and keeps what it reached before. Call whoami to see everything it reaches.`);
    return fail(r.error || `The request is ${r.status || "unknown"}.`);
  });

  server.registerTool("add_team_members", {
    title: "Ask to add people to the team drive",
    description: "Ask to add people to this shared drive by email. Nobody is added by this call: it returns a link for the drive's owner, who opens it, checks the list and confirms with one click. Give the owner the link and say that. Each confirmed person gets an email invitation and signs in with their own address. Only the owner's connection with write access to the whole drive can make this request.",
    inputSchema: { emails: z.array(z.string()).min(1).max(100).describe("Email addresses to add, for example [\"ana@company.com\", \"li@company.com\"]") },
    annotations: ADD_OPEN,
  }, async ({ emails }) => {
    if (!api) return fail("This connection can't ask to add members.");
    const r = await api("POST", "/api/members/request", { emails });
    if (!r.ok) {
      const reason = (r.status === 402 || (r.status === 403 && /\bteam plan\b/i.test(r.error || ""))) ? "Adding members is unavailable for this drive." : (r.error || "request failed");
      return fail(`Error ${r.status}${r.errno ? " " + r.errno : ""}: ${reason}`);
    }
    const lines = [`Nobody is added yet. Ask the drive's owner to open this link and confirm: ${r.confirm_url}`,
      `Asked to add (${r.emails.length}): ${r.emails.join(", ")}`];
    if (r.invalid.length) lines.push(`Left out, not valid or the owner's own address: ${r.invalid.join(", ")}`);
    if (r.already_members.length) lines.push(`Already members: ${r.already_members.join(", ")}`);
    if (r.seats_free < r.emails.length - r.already_members.length) lines.push("The drive does not have room for everyone on this list. The owner can review the request before confirming.");
    lines.push(`The link works once and expires in ${Math.round(r.expires_in / 86400)} days.`);
    return text(lines.join("\n"));
  });
  return server;
}

// MCP clients that fail at initialize or tools/list usually show only the HTTP status, so every refusal of
// the /mcp endpoint carries a JSON-RPC error whose data says why, what to quote to support and where to read.
const DOCS = "https://remotessd.com/agents/connect#troubleshooting";
const requestId = (request) => request.headers.get("cf-ray") || crypto.randomUUID();
function mcpError(request, status, reason, message, headers = {}) {
  const id = requestId(request);
  const h = new Headers(headers);
  h.set("content-type", "application/json");
  h.set("x-request-id", id);
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: null,
    error: { code: status === 401 ? -32001 : -32000, message, data: { reason, status, request_id: id, docs: DOCS } } }), { status, headers: h });
}
// The drive's answer to /api/me, as a reason an agent can act on.
function refusal(me) {
  if (me.status === 401) {
    const e = String(me.error || "");
    return /expired/.test(e) ? "expired_key" : /turned off/.test(e) ? "revoked_key" : "invalid_key";
  }
  if (me.status === 403) return "insufficient_scope";
  if (me.status === 429) return me.errno === "EQUOTA" ? "quota_exceeded" : "rate_limited";
  return "unavailable";
}

const TOKEN_RE = /^rssd_[0-9a-f]{20}_[A-Za-z0-9_-]{43}$/;
const resourceOf = (env, origin) => `${env.PUBLIC_URL || origin}/mcp`;

// The MCP endpoint, reached only with a valid OAuth access token or agent key (ctx.props.key).
const mcpHandler = {
  async fetch(request, env, ctx) {
    const u = new URL(request.url);
    const key = ctx.props && ctx.props.key;
    // Check the key itself on every request (not metered), so a key that was turned off or expired gets a
    // 401 here, and an OAuth client knows to sign in again instead of seeing every tool fail.
    const me = await driveApi(env)("GET", "/api/me", { key });
    if (me.status === 401) {
      const md = `${env.PUBLIC_URL || u.origin}/.well-known/oauth-protected-resource/mcp`;
      return mcpError(request, 401, refusal(me), `remoteSSD key refused: ${me.error || "unauthorized"}`,
        { "www-authenticate": `Bearer error="invalid_token", error_description="the remoteSSD key for this connection is turned off or expired", resource_metadata="${md}"` });
    }
    if (!me.ok) {
      const status = me.status >= 500 ? 503 : me.status;
      return mcpError(request, status, refusal(me), me.error || "drive unavailable", me.retry_after ? { "retry-after": String(me.retry_after) } : {});
    }
    const m = u.pathname.match(/^\/mcp(?:\/([\w-]+))?\/?$/);
    if (!m) return mcpError(request, 404, "not_found", "no MCP endpoint here; use /mcp");
    const drive = (ctx.props.raw && m[1]) || env.DEFAULT_DRIVE || "-";
    const k = me.key || {};
    const limits = [k.folder && k.folder !== "/" ? `only the folder ${k.folder} and what is inside it` : "", k.readOnly ? "read-only (writes are refused)" : ""].filter(Boolean);
    const who = { folder: k.folder || "/", read_only: !!k.readOnly, expires: k.expires ? new Date(k.expires).toISOString() : null };
    const server = buildServer(driveClient(env, drive, `Bearer ${key}`), limits.length ? `This connection is limited to ${limits.join(", ")}. ` : "", who,
      (method, path, body) => driveApi(env)(method, path, { key, body }));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};

const otherRoutes = {
  async fetch(request, env) {
    const r = await signin(request, env);
    if (r) return r;
    if (new URL(request.url).pathname === "/") {
      return new Response("remoteSSD MCP server. Connect an MCP client to /mcp: sign in with OAuth, or send Authorization: Bearer <agent key>.\n");
    }
    return new Response("not found", { status: 404 });
  },
};

function makeProvider(env, origin) {
  const resource = resourceOf(env, origin);
  return new OAuthProvider({
    apiRoute: "/mcp",
    apiHandler: mcpHandler,
    defaultHandler: otherRoutes,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: ["drive:read", "drive:write"],
    resourceMetadata: { resource, resource_name: "remoteSSD", bearer_methods_supported: ["header"] },
    accessTokenTTL: 3600,
    refreshTokenTTL: 30 * 86400,
    refreshTokenIdleTTL: 30 * 86400, // a connection in use keeps working; one idle for 30 days signs in again
    // Agent keys made by hand (Claude Code, Cursor, scripts) are this service's own credential, checked by
    // the same drive that issued them, in mcpHandler.
    resolveExternalToken: async ({ token }) => TOKEN_RE.test(token) ? { props: { key: token, raw: true }, audience: resource } : null,
    // A refresh (and the first code exchange) works only while the connection's key is still on.
    // invalid_grant also revokes the grant and its tokens.
    tokenExchangeCallback: async ({ props, env: e }) => {
      if (!props || !props.key) return;
      const me = await driveApi(e)("GET", "/api/me", { key: props.key });
      if (me.status === 401) throw new OAuthError("invalid_grant", { description: "the remoteSSD key for this connection was turned off" });
      if (!me.ok) throw new OAuthError("temporarily_unavailable", { description: "the drive is not reachable; try again", statusCode: 503 });
    },
  });
}

// OpenAI's domain verification for the ChatGPT plugin directory: the exact token from the submission portal, as
// plain text. The token is the OPENAI_APPS_CHALLENGE setting (npx wrangler secret put OPENAI_APPS_CHALLENGE), so a
// new token needs no code change; with it unset the path answers 404.
const CHALLENGE_PATH = "/.well-known/openai-apps-challenge";
function openaiChallenge(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
  const token = String(env.OPENAI_APPS_CHALLENGE || "").trim();
  const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
  if (!token) return new Response("not found: no OpenAI apps challenge token is set on this server\n", { status: 404, headers });
  return new Response(request.method === "HEAD" ? null : token, { headers });
}

let provider = null, providerFor = null;
export default {
  async fetch(request, env, ctx) {
    request = await unforward(request, env);
    if (new URL(request.url).pathname === CHALLENGE_PATH) return openaiChallenge(request, env);
    const origin = new URL(request.url).origin;
    const want = resourceOf(env, origin);
    if (!provider || providerFor !== want) { provider = makeProvider(env, origin); providerFor = want; }
    return withErrorBody(request, provider.fetch(request, env, ctx));
  },
};

// The OAuth provider answers a missing or unknown token with an empty 401 (or its own OAuth JSON). Keep its
// status and WWW-Authenticate challenge, which clients use for discovery, and give the body the same
// envelope as the other /mcp refusals.
async function withErrorBody(request, pending) {
  const r = await pending;
  if (!/^\/mcp(\/|$)/.test(new URL(request.url).pathname) || (r.status !== 401 && r.status !== 403)) return r;
  const type = r.headers.get("content-type") || "";
  if (type.includes("json")) {
    const b = await r.clone().json().catch(() => null);
    if (b && b.jsonrpc) return r;
  }
  const auth = request.headers.get("authorization") || "";
  const reason = r.status === 403 ? "insufficient_scope" : !auth ? "missing_credentials" : "invalid_key";
  const message = { missing_credentials: "no credential: sign in with OAuth or send Authorization: Bearer <agent key>",
    invalid_key: "the token or agent key is not valid for this server", insufficient_scope: "the token does not allow this" }[reason];
  return mcpError(request, r.status, reason, message, r.headers);
}
