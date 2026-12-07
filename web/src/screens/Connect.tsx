import { useState } from "react";
import { api, session } from "../api";
import { Link } from "../App";
import { Snippet, useAsync } from "../ui";

const TABS = ["Mount", "MCP", "CLI", "Python", "HTTP API"] as const;
type Tab = (typeof TABS)[number];

export function Connect() {
  const cfg = useAsync(() => api.config(), []);
  // ?tab=mcp (any case) opens that tab, for links from elsewhere in the app.
  const asked = new URLSearchParams(location.search).get("tab")?.toLowerCase();
  const [tab, setTab] = useState<Tab>(TABS.find((t) => t.toLowerCase() === asked) || "Mount");
  const drv = session.drive || "<drive>";
  const url = cfg.data?.apiUrl || location.origin;
  const mcp = cfg.data?.mcpUrl || "https://mcp.remotessd.com/mcp";
  const KEY = "rssd_your_agent_key";
  // The CLI talks to app.remotessd.com unless told otherwise.
  const login = url.replace(/\/+$/, "") === "https://app.remotessd.com" ? "" : ` --url ${url}`;

  return (
    <div className="page">
      <div className="page-head"><h1>Connect</h1></div>
      <p className="muted">Reach your drive from your computer, from agents and from code. The snippets below already have your drive (<code>{drv}</code>). Where you see <code>{KEY}</code>, paste a key from <Link to="/keys">Agent keys</Link>: one per agent or machine, so you can turn each off on its own.</p>
      <div className="tabs" role="tablist">{TABS.map((t) => <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{t}</button>)}</div>

      {tab === "Mount" && (
        <div className="stack">
          <section className="card stack">
            <h2>Mac</h2>
            <ol className="steps small">
              <li><a href="https://remotessd.com/download">Download the remoteSSD app</a> (macOS 26 or later).</li>
              <li>Open it and sign in with {session.email || "your email"}.</li>
              <li>Your drive appears at <code>~/remoteSSD</code> and in Finder.</li>
            </ol>
            <p className="tiny">To mount it whenever you log in, turn on Start at login in the remoteSSD menu bar icon.</p>
          </section>
          <section className="card stack">
            <h2>Linux</h2>
            <p className="muted small">The drive appears as a normal folder at <code>~/remoteSSD</code>. Reads are cached on your disk, and changes from others show up live. Needs Node 20 or later and FUSE 3 (<code>sudo apt install fuse3</code>).</p>
            <Snippet code={`npm install -g remotessd\nremotessd login${login}   # paste ${KEY} when asked\nremotessd mount`} />
            <p className="muted small">Create the key in <Link to="/keys">Agent keys</Link>; <code>remotessd login</code> also reads it from stdin. <code>remotessd mount</code> installs the mount program the first time. To mount the drive again at every login:</p>
            <Snippet code="remotessd mount --enable" />
            <p className="tiny">Or install everything at once with <code>curl -fsSL https://remotessd.com/install.sh | sh</code>: the mount program and, if Node 20 or later is there, the <code>remotessd</code> command; it then lists the steps above. Unmount with <code>remotessd unmount</code>; <code>remotessd mount --status</code> shows pending uploads.</p>
          </section>
        </div>
      )}

      {tab === "MCP" && (
        <div className="stack">
          <p className="muted small">Apps that support MCP sign-in (claude.ai, Claude Code, Cursor) open a remoteSSD page in your browser: sign in with your email and choose the folder and access. That creates an agent key named “MCP: …” that you can turn off in <Link to="/keys">Agent keys</Link>. For servers and CI, send an agent key in a header instead.</p>
          <section className="card stack">
            <h2>claude.ai connector</h2>
            <p className="muted small">remoteSSD is in Claude's connector directory: open <a href="https://claude.ai/directory/remotessd" target="_blank" rel="noreferrer">claude.ai/directory/remotessd</a> and connect it, sign in, choose the access and click Allow. Or add it by hand: Settings › Connectors › Add custom connector, name it remoteSSD and paste this URL.</p>
            <Snippet code={mcp} />
          </section>
          <section className="card stack">
            <h2>Claude Code</h2>
            <p className="muted small">Sign in through the browser once (run <code>/mcp</code>, pick <code>remotessd</code>, choose Authenticate):</p>
            <Snippet code={`claude mcp add --transport http remotessd ${mcp}`} />
            <p className="muted small">Or with an agent key (no browser, good for servers and CI):</p>
            <Snippet code={`claude mcp add --transport http remotessd ${mcp} \\\n  --header "Authorization: Bearer ${KEY}"`} />
          </section>
          <section className="card stack">
            <h2>Cursor</h2>
            <p className="muted small">Add this to <code>~/.cursor/mcp.json</code> (or <code>.cursor/mcp.json</code> in a project), then click “Needs login”. To use a key, add <code>"headers": {"{"} "Authorization": "Bearer …" {"}"}</code>; don't commit a file that holds a key.</p>
            <Snippet code={JSON.stringify({ mcpServers: { remotessd: { url: mcp } } }, null, 2)} />
          </section>
          <p className="small muted">Tools: list_files, read_file, write_file, safe_write_file, move, delete, make_folder and search. Each tool call counts at least one operation.</p>
        </div>
      )}

      {tab === "CLI" && (
        <section className="card stack">
          <h2>remoteSSD command line</h2>
          <p className="muted small">Needs Node 20 or later (22 for <code>watch</code>). Commands work like their Unix namesakes; drive paths in <code>cp</code> start with <code>:</code>.</p>
          <Snippet code={`npm install -g remotessd\nremotessd login${login}   # paste ${KEY} when asked`} />
          <Snippet code={`remotessd ls -l /\nremotessd cp ./report.pdf :/reports/report.pdf\nremotessd cat /notes.md\nremotessd search TODO --path /src\nremotessd watch`} />
          <p className="tiny">Or set REMOTESSD_URL={url}, REMOTESSD_DRIVE={drv} and REMOTESSD_KEY in the environment.</p>
        </section>
      )}

      {tab === "Python" && (
        <section className="card stack">
          <h2>Python SDK</h2>
          <p className="muted small">The SDK reads your agent key from <code>REMOTESSD_KEY</code>, so keep it out of your code.</p>
          <Snippet code={`pip install remotessd\nexport REMOTESSD_KEY=${KEY}${login ? `\nexport REMOTESSD_URL=${url}` : ""}`} />
          <Snippet code={`from remotessd import Drive, Conflict\n\nd = Drive()                                     # reads REMOTESSD_KEY\nd.write("/notes.md", "hello\\n")\ntext, v = d.read_text("/notes.md", with_version=True)\nd.safe_write("/notes.md", text + "more\\n", v)   # raises Conflict if someone saved first\nd.append("/log.md", "one line\\n")               # retries safely on conflict`} />
        </section>
      )}

      {tab === "HTTP API" && (
        <section className="card stack">
          <h2>HTTP API</h2>
          <p className="muted small">Every operation is one HTTPS request with your key in <code>Authorization: Bearer</code>.</p>
          <Snippet code={`curl -H "Authorization: Bearer ${KEY}" "${url}/d/${drv}/list?path=/"\ncurl -H "Authorization: Bearer ${KEY}" --data-binary @notes.md "${url}/d/${drv}/write?path=/notes.md"\ncurl -H "Authorization: Bearer ${KEY}" "${url}/d/${drv}/read?path=/notes.md"`} />
          <p className="tiny">Safe writes: add <code>ifVersion=&lt;version you read&gt;</code>; a 409 means someone saved first, so read again and retry. The change feed is a WebSocket at <code>/d/{drv}/watch</code> (<code>Authorization</code> header, or a one-time <code>?ticket=</code> from <code>POST /api/watch-ticket</code>).</p>
        </section>
      )}
    </div>
  );
}
