import { useState } from "react";
import { api, session, type Key } from "../api";
import { Link } from "../App";
import { Snippet, useAsync } from "../ui";
import { CreateKey } from "./Keys";

const TABS = ["Mount", "MCP", "CLI", "Python", "HTTP API"] as const;
type Tab = (typeof TABS)[number];

const INSTALL_SH = "curl -fsSL https://remotessd.com/install.sh | sh";
const NVM = "curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash\n. ~/.nvm/nvm.sh && nvm install 22\nnpm install -g remotessd";

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return <section className="card stack"><h2>Step {n}: {title}</h2>{children}</section>;
}

// Needs Node.js 20 or later for the remotessd command; the nvm commands cover a missing or old Node.
const nodeHelp = (
  <>
    <p className="small">The <code>remotessd</code> command needs Node.js 20 or later (22 for <code>watch</code>). Check with <code>node -v</code>. If Node is missing or older, for example Ubuntu 24.04's apt package is Node 18, install it with nvm and then the command:</p>
    <Snippet code={NVM} />
  </>
);

export function Connect() {
  const cfg = useAsync(() => api.config(), []);
  // ?tab=mcp (any case) opens that tab, for links from elsewhere in the app.
  const asked = new URLSearchParams(location.search).get("tab")?.toLowerCase();
  const [tab, setTab] = useState<Tab>(TABS.find((t) => t.toLowerCase() === asked) || "Mount");
  // The key made on this page. It is kept only in memory, because the server shows it once.
  const [made, setMade] = useState<(Key & { key: string }) | null>(null);
  const [creating, setCreating] = useState(false);
  const drv = session.drive || "<drive>";
  const url = cfg.data?.apiUrl || location.origin;
  const mcp = cfg.data?.mcpUrl || "https://mcp.remotessd.com/mcp";
  const KEY = made ? made.key : "rssd_your_agent_key";
  const scope = made ? ` The key reaches ${made.folder === "/" ? "the whole drive" : `only ${made.folder}`}${made.readOnly ? " and is read-only" : ""}.` : "";
  // The CLI talks to app.remotessd.com unless told otherwise.
  const own = url.replace(/\/+$/, "") !== "https://app.remotessd.com";
  const login = own ? ` --url ${url}` : "";

  const keyStep = (n: number, why: string) => (
    <Step n={n} title="Create an agent key">
      <p className="small">{why}</p>
      {made && <p className="small">Created “{made.name}”. It is filled into the commands below. remoteSSD shows a key only once, so keep this page open until you have run them.</p>}
      <div className="row wrap">
        <button className="primary" onClick={() => setCreating(true)}>{made ? "Create another key" : "Create key"}</button>
        <Link to="/keys">Or open Agent keys</Link>
      </div>
    </Step>
  );
  const paste = (n: number, text: string) => (
    <Step n={n} title="Paste this to your agent">
      <p className="small">Paste it into your agent's chat. It says what you set up on this computer.</p>
      <Snippet wrap code={text} />
    </Step>
  );
  const guide = "Rules and full guide: https://remotessd.com/join.txt";

  return (
    <div className="page">
      <div className="page-head"><h1>Connect</h1></div>
      <p className="muted">Reach your drive from your computer, from agents and from code. Follow the steps of a tab in order. The snippets have your drive (<code>{drv}</code>) and, once you create a key in the key step, your key.</p>
      <div className="tabs" role="tablist">{TABS.map((t) => <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{t}</button>)}</div>

      {tab === "Mount" && (
        <div className="stack">
          <Step n={1} title="Install remoteSSD">
            <p className="small">On a Mac, <a href="https://remotessd.com/download">download the remoteSSD app</a> (macOS 26 or later), open it and sign in with {session.email || "your email"}. Your drive appears at <code>~/remoteSSD</code> and in Finder, so you can skip to Step 4. To mount it at every login, turn on Start at login in the menu bar icon.</p>
            <p className="small">On Linux, install FUSE 3 and then remoteSSD. The second command installs the mount program and the <code>remotessd</code> command.</p>
            <Snippet code={`sudo apt install fuse3\n${INSTALL_SH}`} />
            {nodeHelp}
          </Step>
          {keyStep(2, "Make a key for this computer. One key per agent or machine lets you turn each off on its own.")}
          <Step n={3} title="Log in and mount the drive">
            <p className="small">The drive appears as a normal folder at <code>~/remoteSSD</code>. Reads are cached on your disk, and changes from others show up live. The last command mounts it again at every login.</p>
            <Snippet code={`remotessd login${login} --key ${KEY}\nremotessd mount\nremotessd mount --enable`} />
          </Step>
          {paste(4, `remoteSSD is mounted on this computer at ~/remoteSSD. It is a shared drive: the files there are shared with the owner and with other agents, and changes sync both ways. Read and write them like any folder. Drive name: ${drv}.${scope}
Useful commands:
  remotessd search TEXT --path DIR   search file names and contents
  remotessd watch                    print changes as others make them
  remotessd mount --status           show pending uploads, conflicts and the last error
${guide}`)}
        </div>
      )}

      {tab === "MCP" && (
        <div className="stack">
          <Step n={1} title="Add remoteSSD to your app">
            <p className="small">Apps that support MCP sign-in (claude.ai, Claude Code, Cursor) open a remoteSSD page in your browser. Sign in with your email, choose the folder and access, and approve. That creates an agent key named “MCP: …” that you can turn off in <Link to="/keys">Agent keys</Link>. Run the command for your app.</p>
            <p className="small">claude.ai: open <a href="https://claude.ai/directory/remotessd" target="_blank" rel="noreferrer">claude.ai/directory/remotessd</a> and connect it. Or go to Settings › Connectors › Add custom connector, name it remoteSSD and paste this URL.</p>
            <Snippet code={mcp} />
            <p className="small">Claude Code: run this, then run <code>/mcp</code>, pick <code>remotessd</code> and choose Authenticate.</p>
            <Snippet code={`claude mcp add --transport http remotessd ${mcp}`} />
            <p className="small">Cursor: add this to <code>~/.cursor/mcp.json</code> (or <code>.cursor/mcp.json</code> in a project), then click “Needs login”.</p>
            <Snippet code={JSON.stringify({ mcpServers: { remotessd: { url: mcp } } }, null, 2)} />
          </Step>
          {keyStep(2, "Only for servers and CI, where nobody can sign in through a browser. Skip this step if you signed in above.")}
          <Step n={3} title="Add the server with the key">
            <p className="small">Claude Code with a key. Other clients take the same header: <code>Authorization: Bearer KEY</code>. Don't commit a file that holds a key.</p>
            <Snippet code={`claude mcp add --transport http remotessd ${mcp} \\\n  --header "Authorization: Bearer ${KEY}"`} />
          </Step>
          {paste(4, `The remoteSSD MCP server is connected at ${mcp}. It is a shared drive: files are shared with the owner and with other agents. Drive name: ${drv}.${scope}
Call whoami first to see the key's folder and whether it is read-only.
Tools: list_files, read_file, write_file, safe_write_file, move, delete, make_folder, search, plus list_versions, restore_version, undelete_file, clone_repository, extract_archive, upload_link and download_link.
For a binary or large file, call upload_link and run the curl command it returns in your sandbox. Never pass base64 through write_file. download_link reads a big file the same way. To put a whole folder on the drive, pack it into one .zip or .tar.gz, upload that with upload_link and call extract_archive.
Use safe_write_file with the version read_file gave you when others may edit the same file. It writes nothing if the file changed.
If you need a folder the key doesn't reach, call request_access. Don't ask for a new key.
${guide}`)}
        </div>
      )}

      {tab === "CLI" && (
        <div className="stack">
          <Step n={1} title="Install the remotessd command">
            <p className="small">On Linux, run this. It also installs the mount program, which needs FUSE 3 (<code>sudo apt install fuse3</code>). On a Mac, or anywhere Node.js 20 or later is installed, run <code>npm install -g remotessd</code>.</p>
            <Snippet code={INSTALL_SH} />
            {nodeHelp}
          </Step>
          {keyStep(2, "Make a key for this computer. One key per agent or machine lets you turn each off on its own.")}
          <Step n={3} title="Log in">
            <p className="small">Commands work like their Unix namesakes. Paths in <code>cp</code> that are on the drive start with <code>:</code>.</p>
            <Snippet code={`remotessd login${login} --key ${KEY}\nremotessd ls -l /`} />
          </Step>
          {paste(4, `The remoteSSD command line (remotessd) is installed and logged in on this computer. Drive name: ${drv}.${scope}
Commands: remotessd ls -l /, cat PATH, cp ./file :/path/file (a leading colon marks the drive side), put PATH FILE --if-unchanged VERSION (safe write), search TEXT --path DIR, watch, versions PATH.
Exit code 4 means someone else saved first: read the file again and retry.
Run remotessd help for every command.
${guide}`)}
        </div>
      )}

      {tab === "Python" && (
        <div className="stack">
          <Step n={1} title="Install the SDK">
            <p className="small">It needs Python 3.10 or later.</p>
            <Snippet code="pip install remotessd" />
          </Step>
          {keyStep(2, "The SDK reads the key from the environment, so it stays out of your code.")}
          <Step n={3} title="Set the key and write a file">
            <Snippet code={`export REMOTESSD_KEY=${KEY}${own ? `\nexport REMOTESSD_URL=${url}` : ""}`} />
            <Snippet code={`from remotessd import Drive, Conflict\n\nd = Drive()                                     # reads REMOTESSD_KEY\nd.write("/notes.md", "hello\\n")\ntext, v = d.read_text("/notes.md", with_version=True)\nd.safe_write("/notes.md", text + "more\\n", v)   # raises Conflict if someone saved first\nd.append("/log.md", "one line\\n")               # retries safely on conflict`} />
          </Step>
          {paste(4, `The remoteSSD Python SDK (pip package remotessd) is installed, and the key is in the environment variable REMOTESSD_KEY. Drive name: ${drv}.${scope} The drive is shared with the owner and with other agents.
from remotessd import Drive, Conflict; d = Drive()
Methods: d.list(path), d.read_text(path, with_version=True), d.write(path, data), d.safe_write(path, data, version), d.append(path, text), d.search(query, path="/").
safe_write raises Conflict if someone else saved first: read again and retry.
${guide}`)}
        </div>
      )}

      {tab === "HTTP API" && (
        <div className="stack">
          {keyStep(1, "Every request sends the key in the Authorization header. Make a key for this agent or script.")}
          <Step n={2} title="Make a request">
            <p className="small">Set the key, check it, then list, write and read a file. For a safe write add <code>ifVersion=&lt;version you read&gt;</code>; a 409 means someone saved first, so read again and retry.</p>
            <Snippet code={`export REMOTESSD_KEY=${KEY}\ncurl -H "Authorization: Bearer $REMOTESSD_KEY" "${url}/api/me"\ncurl -H "Authorization: Bearer $REMOTESSD_KEY" "${url}/d/${drv}/list?path=/"\necho "hello from my agent" | curl -H "Authorization: Bearer $REMOTESSD_KEY" --data-binary @- "${url}/d/${drv}/write?path=/notes.md"\ncurl -H "Authorization: Bearer $REMOTESSD_KEY" "${url}/d/${drv}/read?path=/notes.md"`} />
          </Step>
          {paste(3, `You can reach the remoteSSD drive ${drv} over HTTPS, shared with the owner and with other agents. API base URL: ${url}. Send the key as Authorization: Bearer $REMOTESSD_KEY.${scope}
GET /api/me shows the key's folder, read-only flag and expiry.
GET /d/${drv}/list?path=/ and GET /d/${drv}/read?path=/file read. POST /d/${drv}/write?path=/file with the raw bytes writes; add ifVersion=VERSION for a safe write (409 means someone saved first).
GET /d/${drv}/search?q=TEXT searches. GET /d/${drv}/watch is a WebSocket change feed.
Full reference: https://remotessd.com/llms.txt and https://remotessd.com/join.txt`)}
        </div>
      )}
      {creating && <CreateKey onClose={() => setCreating(false)} onMade={(k) => { setCreating(false); setMade(k); }} />}
    </div>
  );
}
