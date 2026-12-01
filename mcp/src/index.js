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
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

const READ_MAX = 256 * 1024; // most bytes one read_file call returns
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

function buildServer(call, limits = "") {
  const server = new McpServer({ name: "remotessd", version: "0.1.0" }, {
    instructions: "remoteSSD is a shared drive that people and other agents use at the same time. Paths start with / (for example /notes.md). " + limits +
      "Use safe_write_file whenever you change a file someone else may also change, and follow its retry loop on a conflict. " + SAFE_WRITE_HELP,
  });
  const P = z.string().describe("Path on the drive, starting with /, for example /reports/q3.md");

  server.registerTool("list_files", {
    title: "List a folder",
    description: "List the files and folders directly inside a folder on the shared drive. Returns one line per entry: type (file/folder/link), size in bytes, version, last change time (UTC), and path. Use path \"/\" for the top of the drive.",
    inputSchema: { path: P.default("/") },
    annotations: { readOnlyHint: true },
  }, async ({ path }) => {
    const r = await call("list", { path });
    const b = await json(r);
    if (!r.ok) return fail(explain(r.status, b, path));
    const kind = { f: "file", d: "folder", l: "link" };
    const lines = b.entries.sort((a, c) => a.path.localeCompare(c.path)).map((e) =>
      `${kind[e.kind] || e.kind}\t${e.size}\tv${e.version}\t${new Date(e.mtime).toISOString()}\t${e.path}${e.kind === "d" ? "/" : ""}`);
    return text(lines.length ? `${lines.length} entries in ${b.dir.path}\ntype\tsize\tversion\tmodified\tpath\n` + lines.join("\n") : `${b.dir.path} is empty.`);
  });

  server.registerTool("read_file", {
    title: "Read a file",
    description: `Read a file from the shared drive. The first line of the answer gives the file's version and size; keep the version if you plan to change the file with safe_write_file. Text comes back as is. A file that is not valid UTF-8 text comes back as base64. At most ${READ_MAX} bytes come back per call: for a bigger file, pass offset and length to read it in parts.`,
    inputSchema: {
      path: P,
      offset: z.number().int().min(0).optional().describe("First byte to read. Default 0."),
      length: z.number().int().min(1).max(READ_MAX).optional().describe(`How many bytes to read. Default and maximum ${READ_MAX}.`),
    },
    annotations: { readOnlyHint: true },
  }, async ({ path, offset = 0, length = READ_MAX }) => {
    const r = await call("read", { path }, { headers: { range: `bytes=${offset}-${offset + length - 1}` } });
    if (r.status === 416) return text(`version unknown; offset ${offset} is at or past the end of ${path}.`);
    if (!r.ok) return fail(explain(r.status, await json(r), path));
    const md = JSON.parse(r.headers.get("x-meta") || "{}");
    const buf = new Uint8Array(await r.arrayBuffer());
    let body, enc = "utf-8";
    try { body = new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { enc = "base64"; let bin = ""; for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode(...buf.subarray(i, i + 8192)); body = btoa(bin); }
    const end = offset + buf.length;
    const more = end < md.size ? ` Only bytes ${offset}-${end - 1} are shown; call again with offset ${end} for the rest.` : "";
    return text(`path ${md.path} | version ${md.version} | size ${md.size} bytes | encoding ${enc}.${more}\n---\n${body}`);
  });

  const contentArgs = {
    content: z.string().describe("The complete new content of the file (it replaces the whole file)."),
    encoding: z.enum(["utf-8", "base64"]).default("utf-8").describe("utf-8 for text (default), base64 for binary data."),
  };
  const toBytes = (content, encoding) => encoding === "base64" ? Uint8Array.from(atob(content), (c) => c.charCodeAt(0)) : new TextEncoder().encode(content);

  server.registerTool("write_file", {
    title: "Write a file (last save wins)",
    description: "Create or replace a whole file on the shared drive. Missing parent folders are created. If someone else saved the file after you read it, their change is overwritten (the old version stays in the drive's history). To change a file that others may edit too, use safe_write_file instead.",
    inputSchema: { path: P, ...contentArgs },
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

  server.registerTool("move", {
    title: "Move or rename",
    description: "Move or rename a file or a whole folder in one atomic step. If a file already exists at the destination, it is replaced (like mv). A folder can only replace an empty folder. The destination's parent folder must exist.",
    inputSchema: { from: P.describe("Current path"), to: P.describe("New path") },
    annotations: { destructiveHint: true },
  }, async ({ from, to }) => {
    const r = await call("mv", { path: from, to });
    const b = await json(r);
    if (!r.ok) return fail(explain(r.status, b, r.status === 404 ? `${from} or the folder of ${to}` : from));
    return text(`Moved ${from} to ${to} (${b.moved} entr${b.moved === 1 ? "y" : "ies"}).`);
  });

  server.registerTool("delete", {
    title: "Delete a file or empty folder",
    description: "Delete a file, a link, or an empty folder. Folders must be emptied first. Pass expected_version to delete a file only if it is still the version you read. Deleted files can be brought back by the drive owner from history.",
    inputSchema: { path: P, expected_version: z.number().int().min(1).optional().describe("Only delete if the file is still at this version.") },
    annotations: { destructiveHint: true },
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

  server.registerTool("search", {
    title: "Search files",
    description: "Find files by name and by text inside them. Name search matches the file or folder name (not the whole path). Text search looks inside text files up to 64 KB; bigger files and binary files are only found by name. Matching is a plain substring, case-insensitive for A-Z only (no regex, no word stemming). Returns at most `limit` results, with up to 3 matching lines per file.",
    inputSchema: {
      query: z.string().min(1).describe("Text to look for."),
      path: P.default("/").describe("Only search inside this folder. Default: the whole drive."),
      in: z.enum(["both", "name", "content"]).default("both").describe("Search names, contents, or both."),
      limit: z.number().int().min(1).max(200).default(50),
    },
    annotations: { readOnlyHint: true },
  }, async ({ query, path, in: where, limit }) => {
    const r = await call("search", { q: query, path, in: where === "both" ? undefined : where, limit });
    const b = await json(r);
    if (!r.ok) return fail(explain(r.status, b, path));
    if (!b.results.length) return text(`No matches for "${query}" in ${path}.`);
    const out = b.results.map((x) => x.match === "name"
      ? `${x.path}${x.kind === "d" ? "/" : ""}  (name match, v${x.version}, ${x.size} bytes)`
      : `${x.path}  (v${x.version})\n` + x.lines.map((l) => `  ${l.line}: ${l.text}`).join("\n"));
    return text(`${b.results.length} match(es) for "${query}"${b.truncated ? " (more exist; narrow the folder or raise limit)" : ""}:\n` + out.join("\n"));
  });
  return server;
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
      return Response.json({ jsonrpc: "2.0", error: { code: -32001, message: `remoteSSD key refused: ${me.error || "unauthorized"}` }, id: null },
        { status: 401, headers: { "www-authenticate": `Bearer error="invalid_token", error_description="the remoteSSD key for this connection is turned off or expired", resource_metadata="${md}"` } });
    }
    if (!me.ok) return Response.json({ jsonrpc: "2.0", error: { code: -32000, message: me.error || "drive unavailable" }, id: null }, { status: me.status >= 500 ? 503 : me.status });
    const m = u.pathname.match(/^\/mcp(?:\/([\w-]+))?\/?$/);
    if (!m) return new Response("not found", { status: 404 });
    const drive = (ctx.props.raw && m[1]) || env.DEFAULT_DRIVE || "-";
    const k = me.key || {};
    const limits = [k.folder && k.folder !== "/" ? `only the folder ${k.folder} and what is inside it` : "", k.readOnly ? "read-only (writes are refused)" : ""].filter(Boolean);
    const server = buildServer(driveClient(env, drive, `Bearer ${key}`), limits.length ? `This connection is limited to ${limits.join(", ")}. ` : "");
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

let provider = null, providerFor = null;
export default {
  fetch(request, env, ctx) {
    const origin = new URL(request.url).origin;
    const want = resourceOf(env, origin);
    if (!provider || providerFor !== want) { provider = makeProvider(env, origin); providerFor = want; }
    return provider.fetch(request, env, ctx);
  },
};
