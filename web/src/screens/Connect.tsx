import { useState } from "react";
import { api, session } from "../api";
import { Link } from "../App";
import { Snippet, useAsync } from "../ui";

const TABS = ["Mount", "MCP", "CLI", "Python", "HTTP API"] as const;
type Tab = (typeof TABS)[number];

export function Connect() {
  const cfg = useAsync(() => api.config(), []);
  const [tab, setTab] = useState<Tab>("Mount");
  const drv = session.drive || "<drive>";
  const url = cfg.data?.apiUrl || location.origin;
  const mcp = cfg.data?.mcpUrl || "https://mcp.remotessd.com/mcp";
  const KEY = "rssd_your_agent_key";

  return (
    <div className="page">
      <div className="page-head"><h1>Connect</h1></div>
      <p className="muted">Reach your drive from your computer, from agents and from code. The snippets below already have your drive (<code>{drv}</code>). Where you see <code>{KEY}</code>, paste a key from <Link to="/keys">Agent keys</Link>: one per agent or machine, so you can turn each off on its own.</p>
      <div className="tabs" role="tablist">{TABS.map((t) => <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{t}</button>)}</div>

      {tab === "Mount" && (
        <div className="stack">
          <section className="card stack">
            <h2>Linux</h2>
            <p className="muted small">The drive appears as a normal folder. Reads are cached on your disk, and changes from others show up live. Needs FUSE 3 (<code>sudo apt install fuse3</code>).</p>
            <Snippet code={`export DRIVE_URL=${url}\nexport DRIVE_KEY=${KEY}\nmkdir -p ~/remoteSSD\nremotessd-mount -drive ${drv} -mount ~/remoteSSD`} />
            <p className="tiny">Unmount with <code>fusermount3 -u ~/remoteSSD</code>.</p>
          </section>
          <section className="card stack">
            <h2>Mac</h2>
            <p className="muted small">Install the remoteSSD app, open it and sign in with {session.email || "your email"}. Turn the drive on once in System Settings › General › Login Items &amp; Extensions. It then shows under Locations in Finder and mounts again after a restart.</p>
            <p className="tiny">The Mac app (macOS 26 and later) is not released yet. Until then, use an agent key with the CLI, MCP or Python below.</p>
          </section>
        </div>
      )}

      {tab === "MCP" && (
        <div className="stack">
          <p className="muted small">Apps that support MCP sign-in (claude.ai, Claude Code, Cursor) open a remoteSSD page in your browser: sign in with your email and choose the folder and access. That creates an agent key named “MCP: …” that you can turn off in <Link to="/keys">Agent keys</Link>. For servers and CI, send an agent key in a header instead.</p>
          <section className="card stack">
            <h2>claude.ai connector</h2>
            <p className="muted small">Settings › Connectors › Add custom connector. Name it remoteSSD and paste this URL; leave the OAuth client ID and secret empty. Click Connect, sign in, choose the access and click Allow.</p>
            <Snippet code={mcp} />
          </section>
          <section className="card stack">
            <h2>Claude Code</h2>
            <p className="muted small">Sign in through the browser once (run <code>/mcp</code>, pick remotessd, choose Authenticate):</p>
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
          <h2>remotessd command line</h2>
          <p className="muted small">Needs Node 22 or later. Commands work like their Unix namesakes; drive paths in <code>cp</code> start with <code>:</code>.</p>
          <Snippet code={`npm install -g remotessd\nremotessd login --url ${url} --drive ${drv}   # paste ${KEY} when asked`} />
          <Snippet code={`remotessd ls -l /\nremotessd cp ./report.pdf :/reports/report.pdf\nremotessd cat /notes.md\nremotessd search TODO --path /src\nremotessd watch`} />
          <p className="tiny">Or set REMOTESSD_URL={url}, REMOTESSD_DRIVE={drv} and REMOTESSD_KEY in the environment.</p>
        </section>
      )}

      {tab === "Python" && (
        <section className="card stack">
          <h2>Python SDK</h2>
          <Snippet code={`pip install remotessd`} />
          <Snippet code={`from remotessd import Drive, Conflict\n\nd = Drive(url="${url}", drive="${drv}", key="${KEY}")\nd.write("/notes.md", "hello\\n")\ntext, v = d.read_text("/notes.md", with_version=True)\nd.safe_write("/notes.md", text + "more\\n", v)   # raises Conflict if someone saved first\nd.append("/log.md", "one line\\n")                 # retries safely on conflict`} />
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
