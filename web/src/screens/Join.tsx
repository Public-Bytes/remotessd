import { useEffect, useRef, useState } from "react";
import { api, drive, session, ApiError, type JoinReq } from "../api";
import { Logo, Icon } from "../ui";

// Agent sign-up approval. The agent called POST /api/join with the person's email; the emailed link opens
// /join?token=... This page signs the person in with a POST (so mail scanners that open links can't use it
// up), then shows which agent asked, the code the agent shows, and the access to give. After that the URL is
// /join?id=<join_id>, so a reload works with the saved session. A link opened a second time no longer signs
// in, but it names the request, so the page continues with /join?id=<join_id> (after a sign-in if needed).
export function Join({ onSignedIn, onNeedSignIn }: { onSignedIn: () => void; onNeedSignIn: (back: string) => void }) {
  const qs = new URLSearchParams(location.search);
  const token = qs.get("token");
  const [id, setId] = useState(qs.get("id"));
  const [req, setReq] = useState<JoinReq | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [scope, setScope] = useState<"all" | "folder">("all");
  const [folder, setFolder] = useState("/");
  const [ro, setRo] = useState(false);
  const [busy, setBusy] = useState(false);
  const started = useRef(false);
  // Folder browser for "One folder": the subfolders of `folder`, read with the person's session like the
  // Files screen. If the listing fails (say an encrypted drive this browser hasn't unlocked), a path can be typed.
  const [dirs, setDirs] = useState<string[] | null>(null);
  const [listErr, setListErr] = useState(false);
  useEffect(() => {
    if (scope !== "folder" || !req || req.status !== "pending") return;
    let live = true;
    setDirs(null);
    drive.list(folder).then(
      (r) => { if (live) { setListErr(false); setDirs(r.entries.filter((e) => e.kind === "d").map((e) => e.path.split("/").pop() || e.path).sort((a, b) => a.localeCompare(b))); } },
      () => { if (live) setListErr(true); },
    );
    return () => { live = false; };
  }, [scope, folder, req?.id, req?.status]);
  // A request for more access starts on "one folder", at the folder the agent suggested.
  const widen = !!req?.widen_from;
  useEffect(() => { if (req?.widen_from) { setScope("folder"); if (req.folder && req.folder !== "/") setFolder(req.folder); } }, [req?.id]);
  const into = (name: string) => setFolder((folder === "/" ? "" : folder) + "/" + name);
  const up = () => setFolder(folder.split("/").slice(0, -1).join("/") || "/");
  const msg = (e: unknown) => e instanceof ApiError ? e.message.charAt(0).toUpperCase() + e.message.slice(1) : "Couldn't reach remoteSSD. Check your connection and try again.";

  const show = (jid: string) => {
    setId(jid);
    history.replaceState(null, "", "/join?id=" + jid);
    if (!session.token) return onNeedSignIn("/join?id=" + jid);
    api.joinInfo(jid).then(setReq, (e) => setErr(e instanceof ApiError && e.status === 404
      ? "You're signed in with a different email from the one your agent used. Sign out, sign in with that email, then open the link again."
      : msg(e)));
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (token) {
      history.replaceState(null, "", "/join"); // the token works once; keep it out of history
      api.joinOpen(token).then(
        (r) => { session.save(r.session, r.account.email); onSignedIn(); setReq(r.join); setId(r.join.id); history.replaceState(null, "", "/join?id=" + r.join.id); },
        (e) => e instanceof ApiError && e.errno === "EUSED" && e.body?.join_id ? show(e.body.join_id) : setErr(msg(e)),
      );
    } else if (id) {
      show(id);
    } else {
      setErr("This page opens from the link in your email. Ask your agent to start again if you lost it.");
    }
  }, []);

  const decide = async (approve: boolean) => {
    if (!req) return;
    setBusy(true); setErr(null);
    try { setReq(await api.joinDecide(req.id, approve, scope === "all" ? "/" : folder, ro)); }
    catch (e) { setErr(msg(e)); if (e instanceof ApiError && e.body?.status) setReq({ ...req, status: e.body.status }); }
    finally { setBusy(false); }
  };
  const folderOk = scope === "all" || /^\/[^\0]*[^/\s]/.test(folder.trim());

  return (
    <div className="auth join">
      <div className="card">
        <div className="logo"><Logo height={30} /></div>
        {!req && !err && <div className="stack"><h1 style={{ fontSize: 20 }}>Signing you in…</h1><p className="muted">One moment.</p></div>}
        {!req && err && (
          <div className="stack">
            <h1 style={{ fontSize: 20 }}>That link didn't work</h1>
            <div className="notice err" role="alert">{err}</div>
            <a className="btn" href="/files">Go to your files</a>
          </div>
        )}
        {req && req.status === "pending" && (
          <div className="stack" data-testid="join-approve">
            <div className="stack" style={{ gap: 6 }}>
              <h1 style={{ fontSize: 20 }} className="agent">{widen ? `${req.agent} wants more access` : `${req.agent} wants access to your remoteSSD drive`}</h1>
              {widen && <p className="small">It can already reach <code>{req.widen_from === "/" ? "the whole drive (read-only)" : req.widen_from}</code>. It keeps that, and gets what you add here.</p>}
              <p className="muted small">Signed in as <b style={{ color: "var(--ink)" }}>{req.email}</b>. Approve only if you just asked this agent for this and it shows this code:</p>
            </div>
            <div className="code" data-testid="join-code" aria-label="Code">{req.code}</div>
            <fieldset>
              <legend>{widen ? "What to add" : "What it can reach"}</legend>
              <label className="opt"><input type="radio" name="scope" checked={scope === "all"} onChange={() => setScope("all")} /><span>The whole drive</span></label>
              <label className="opt"><input type="radio" name="scope" checked={scope === "folder"} onChange={() => { setScope("folder"); if (folder === "/") setFolder("/"); }} />
                <span className="grow">{widen ? "One more folder" : "One folder"}<span className="tiny">{widen ? "It still can't see anything else." : "It can't see anything outside it."}</span></span></label>
              {scope === "folder" && !listErr && (
                <div className="picker" data-testid="join-picker">
                  <div className="where"><button type="button" className="icon ghost" aria-label="Up one folder" onClick={up} disabled={folder === "/"}><Icon n="back" /></button>
                    <code>{folder}</code></div>
                  <ul>
                    {dirs === null && <li className="muted small">Loading folders…</li>}
                    {dirs && dirs.length === 0 && <li className="muted small">No folders inside. The agent gets <code>{folder}</code>.</li>}
                    {dirs && dirs.map((n) => <li key={n}><button type="button" onClick={() => into(n)}><Icon n="folder" className="folder" /><span>{n}</span></button></li>)}
                  </ul>
                </div>
              )}
              {scope === "folder" && listErr && <label className="field">Folder<input autoFocus value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="/projects/site" data-testid="join-folder" /></label>}
            </fieldset>
            <fieldset>
              <legend>What it can do</legend>
              <label className="opt"><input type="radio" name="ro" checked={!ro} onChange={() => setRo(false)} /><span>Read and change files</span></label>
              <label className="opt"><input type="radio" name="ro" checked={ro} onChange={() => setRo(true)} /><span>Only read files</span></label>
            </fieldset>
            {err && <div className="notice err" role="alert">{err}</div>}
            <div className="actions">
              <button onClick={() => decide(false)} disabled={busy}>Deny</button>
              <button className="primary" onClick={() => decide(true)} disabled={busy || !folderOk}>{widen ? (scope === "folder" && folder !== "/" ? `Add ${folder.split("/").pop()}` : scope === "all" ? "Add the whole drive" : "Add") : scope === "folder" && folder !== "/" ? `Approve ${folder.split("/").pop()}` : "Approve"}</button>
            </div>
            <p className="tiny">You can turn this agent's key off any time in Agent keys. It cuts off only this agent.</p>
          </div>
        )}
        {req && (req.status === "approved" || req.status === "delivered") && (
          <div className="stack" data-testid="join-approved">
            <h1 style={{ fontSize: 20 }} className="agent">{widen ? `${req.agent} has more access` : `${req.agent} is approved`}</h1>
            {widen && <p className="muted">It now reaches {req.folders && req.folders[0] !== "/" ? req.folders.map((f, i) => <span key={f}>{i ? ", " : ""}<code>{f}</code></span>) : "your whole drive"}, with the same key, so it lost nothing it had. Go back to your agent and tell it you approved.</p>}
            {!widen && <p className="muted">It can {req.read_only ? "read" : "read and change"} {req.folder && req.folder !== "/" ? <>files in <code>{req.folder}</code></> : "your whole drive"}. Go back to your agent: it finishes the setup and checks that it works.</p>}
            <p className="muted small">Its key appears in Agent keys as “{req.agent}”. Turn it off there to cut it off.</p>
            <div className="row wrap"><a className="btn primary" href="/files">Open your drive</a><a className="btn" href="/keys">Agent keys</a></div>
          </div>
        )}
        {req && req.status === "denied" && (
          <div className="stack" data-testid="join-denied">
            <h1 style={{ fontSize: 20 }}>Denied</h1>
            <p className="muted">{req.agent} gets no access. Nothing else changed.</p>
            <a className="btn" href="/files">Go to your files</a>
          </div>
        )}
        {req && req.status === "expired" && (
          <div className="stack">
            <h1 style={{ fontSize: 20 }}>This request expired</h1>
            <p className="muted">Requests last 15 minutes. Ask your agent to start again.</p>
            <a className="btn" href="/files">Go to your files</a>
          </div>
        )}
      </div>
    </div>
  );
}
