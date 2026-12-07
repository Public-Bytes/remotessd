import { useState } from "react";
import { api, ApiError, type Key } from "../api";
import { Link } from "../App";
import { CopyButton, Icon, Modal, fmtWhen, toast, useAsync } from "../ui";
import { FolderPicker } from "../FolderPicker";

const EXPIRY = [
  { v: "", label: "Never" },
  { v: "300", label: "5 minutes" },
  { v: "1800", label: "30 minutes" },
  { v: "3600", label: "1 hour" },
  { v: "14400", label: "4 hours" },
  { v: "43200", label: "12 hours" },
];

export function Keys() {
  const keys = useAsync(() => api.keys(), []);
  const pending = useAsync(() => api.joinPending(), []);
  const waiting = pending.data?.requests || [];
  const [creating, setCreating] = useState(false);
  const [made, setMade] = useState<(Key & { key: string }) | null>(null);
  const [off, setOff] = useState<Key | null>(null);
  const list = (keys.data?.keys || []).filter((k) => k.kind === "agent");
  const active = list.filter((k) => k.active), inactive = list.filter((k) => !k.active).reverse();

  return (
    <div className="page">
      <div className="page-head">
        <h1>Agent keys</h1>
        <button className="primary" onClick={() => setCreating(true)}><Icon n="plus" />New key</button>
      </div>
      <p className="muted">Give each agent its own key, so you can tell its access apart and turn it off without touching anything else. A key can be limited to one folder, made read-only, or set to expire. See <Link to="/connect">Connect</Link> for where to paste it.</p>
      {waiting.length > 0 && (
        <section className="stack" data-testid="pending-requests" style={{ gap: 8 }}>
          <h2 style={{ fontSize: 15, margin: 0 }}>Waiting for your approval</h2>
          <div className="card flush">
            {waiting.map((r) => (
              <div className="key-row pending" key={r.id}>
                <div className="grow">
                  <b>{r.agent}</b>
                  <div className="small muted">
                    {r.widen_from ? <>More access{r.folder && r.folder !== "/" ? <>: add <code>{r.folder}</code></> : null}. It reaches <code>{r.widen_from}</code> now.</> : "A new agent asks to connect."}
                    {" "}Code <code>{r.code}</code>, expires {fmtWhen(r.expires)}.
                  </div>
                </div>
                <button onClick={async () => {
                  try { await api.joinDecide(r.id, false, "/", false); toast(`Denied ${r.agent}`); } catch (e) { toast(e instanceof ApiError ? e.message : "Couldn't deny it"); }
                  pending.reload();
                }}>Deny</button>
                <a className="btn primary" href={"/join?id=" + r.id}>Review</a>
              </div>
            ))}
          </div>
        </section>
      )}
      {keys.error && <div className="notice err">{String(keys.error.message || keys.error)}</div>}
      <div className="card flush">
        {keys.loading && !keys.data ? <div className="empty">Loading…</div> : active.length === 0 ? (
          <div className="empty"><Icon n="key" /><b style={{ color: "var(--ink)" }}>No active agent keys</b><span>Create one for each agent that should reach your drive.</span></div>
        ) : active.map((k) => <KeyRow key={k.id} k={k} onOff={() => setOff(k)} />)}
      </div>
      {inactive.length > 0 && (
        <details>
          <summary className="muted small" style={{ cursor: "pointer", padding: "4px 0" }}>Turned off and expired ({inactive.length})</summary>
          <div className="card flush" style={{ marginTop: 10 }}>{inactive.map((k) => <KeyRow key={k.id} k={k} />)}</div>
        </details>
      )}
      {creating && <CreateKey onClose={() => setCreating(false)} onMade={(k) => { setCreating(false); setMade(k); keys.reload(); }} />}
      {made && (
        <Modal title="Your new key" onClose={() => setMade(null)}>
          <div className="notice">Copy it now. For your safety it's shown only once; remoteSSD keeps only a fingerprint of it.</div>
          <div className="secret"><code data-testid="new-key">{made.key}</code></div>
          <div className="small muted">{describe(made)}</div>
          <div className="acts"><CopyButton text={made.key} label="Copy key" className="primary" /><button onClick={() => setMade(null)}>Done</button></div>
        </Modal>
      )}
      {off && (
        <Modal title={`Turn off “${off.name}”?`} onClose={() => setOff(null)}>
          <p className="muted">Any agent using this key loses access at once, including open change-feed connections. Other keys keep working. This can't be undone.</p>
          <div className="acts"><button onClick={() => setOff(null)}>Cancel</button>
            <button className="primary" style={{ background: "var(--danger)", color: "#fff" }} onClick={async () => {
              try { await api.revokeKey(off.id); toast(`Turned off ${off.name}`); } catch (e) { toast(e instanceof ApiError ? e.message : "Couldn't turn it off"); }
              setOff(null); keys.reload();
            }}>Turn off</button></div>
        </Modal>
      )}
    </div>
  );
}

const describe = (k: Key) => [
  k.folder === "/" ? "Whole drive" : `Only ${k.folder}`,
  k.readOnly ? "read-only" : "read and write",
  k.expires ? `expires ${fmtWhen(k.expires)}` : "no expiry",
  ...(k.member ? [`made by ${k.member}`] : []),
].join(" · ");

function KeyRow({ k, onOff }: { k: Key; onOff?: () => void }) {
  return (
    <div className="keyrow" data-key-name={k.name}>
      <Icon n="key" />
      <div className="grow">
        <div style={{ fontWeight: 500, overflowWrap: "anywhere" }}>{k.name}</div>
        <div className="tiny">{describe(k)} · made {fmtWhen(k.created)}</div>
      </div>
      {k.active ? <span className="pill ok">Active</span> : <span className="pill off">{k.revoked ? "Turned off" : "Expired"}</span>}
      {onOff && <button className="danger" onClick={onOff}>Turn off</button>}
    </div>
  );
}

export function CreateKey({ onClose, onMade }: { onClose: () => void; onMade: (k: Key & { key: string }) => void }) {
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"all" | "folder">("all");
  const [folder, setFolder] = useState("/");
  const [ro, setRo] = useState(false);
  const [ttl, setTtl] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const f = scope === "all" ? "/" : "/" + folder.split("/").filter(Boolean).join("/");
    setWorking(true); setErr(null);
    try { onMade(await api.createKey({ name: name.trim() || "agent", folder: f, readOnly: ro, ttl: ttl ? Number(ttl) : null })); }
    catch (x) { setErr(x instanceof ApiError ? x.message : "Couldn't create the key"); setWorking(false); }
  };
  return (
    <Modal title="New agent key" onClose={onClose}>
      <form className="stack choose" onSubmit={submit}>
        <label className="field">Name<input autoFocus placeholder="e.g. build bot, research agent" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} /></label>
        <fieldset>
          <legend>What it can reach</legend>
          <label className="opt"><input type="radio" name="scope" checked={scope === "all"} onChange={() => setScope("all")} /><span>The whole drive</span></label>
          <label className="opt"><input type="radio" name="scope" checked={scope === "folder"} onChange={() => setScope("folder")} />
            <span className="grow">One folder<span className="tiny">The agent sees and changes only that folder.</span></span></label>
          {scope === "folder" && <FolderPicker folder={folder} onChange={setFolder} empty="The key gets" testid="key" />}
        </fieldset>
        <label className="row" style={{ fontWeight: 500, fontSize: 14 }}><input type="checkbox" checked={ro} onChange={(e) => setRo(e.target.checked)} /> Read-only <span className="tiny" style={{ fontWeight: 400 }}>can read, can't save, move or delete</span></label>
        <label className="field">Expires<select value={ttl} onChange={(e) => setTtl(e.target.value)}>{EXPIRY.map((x) => <option key={x.v} value={x.v}>{x.label}</option>)}</select></label>
        {err && <div className="notice err">{err}</div>}
        <div className="acts"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={working}>{working ? "Creating…" : "Create key"}</button></div>
      </form>
    </Modal>
  );
}
