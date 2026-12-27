import { useState } from "react";
import { api, session, ApiError, type Drives } from "../api";
import { BUILD_ID } from "../App";
import { shellName } from "../shell";
import { getThemePref, setThemePref, type ThemePref } from "../theme";
import { Modal, toast } from "../ui";
import { RestoreDrive } from "./RestoreDrive";

export function Account({ drives, onSwitched, onSignedOut, onDeleted }: { drives: Drives | null; onSwitched: () => void; onSignedOut: () => void; onDeleted: () => void }) {
  const member = drives?.role === "member";
  const [theme, setTheme] = useState<ThemePref>(getThemePref());
  const [working, setWorking] = useState(false);
  // Opened by the emailed confirmation link (/signin?then=delete signs in, then lands on /account?delete=1).
  const [deleting, setDeleting] = useState(new URLSearchParams(location.search).get("delete") === "1");
  const signOut = async () => {
    setWorking(true);
    try { await api.logout(); } catch { /* the session is dropped here either way */ }
    session.clear(); onSignedOut();
  };
  const closeDelete = () => { setDeleting(false); if (location.search) history.replaceState(null, "", "/account"); };
  return (
    <div className="page">
      <div className="page-head"><h1>Account</h1></div>
      <section className="card stack">
        <div><div className="muted small">Signed in as</div><div style={{ fontWeight: 500, overflowWrap: "anywhere" }}>{session.email}</div></div>
        <div><div className="muted small">Drive</div><code>{session.drive}</code>
          {member && <div className="tiny">Team drive of {drives?.drives.find((d) => d.drive === drives.current)?.owner}</div>}</div>
        {drives && drives.drives.length > 1 && <SwitchDrive drives={drives} onSwitched={onSwitched} />}
        <div><button onClick={signOut} disabled={working}>{working ? "Signing out…" : "Sign out"}</button></div>
        <p className="tiny">Signing out ends this session only. Agent keys keep working until you turn them off.</p>
      </section>
      <section className="card stack">
        <h2>Appearance</h2>
        <div className="row wrap" role="radiogroup" aria-label="Theme">
          {(["system", "light", "dark"] as ThemePref[]).map((t) => (
            <button key={t} role="radio" aria-checked={theme === t} className={theme === t ? "primary" : ""} onClick={() => { setThemePref(t); setTheme(t); }}>
              {t === "system" ? "Match system" : t === "light" ? "Light" : "Dark"}
            </button>
          ))}
        </div>
      </section>
      {!member && <RestoreDrive />}
      {member ? (
        <section className="card stack">
          <h2>Delete account</h2>
          <p className="muted small">This is a team drive, so only its owner can delete it.{drives && drives.drives.some((d) => d.role === "owner") ? " To delete your own account, switch to your own drive first." : ""}</p>
        </section>
      ) : <section className="card stack danger-zone">
        <h2>Delete account</h2>
        <p className="muted small">Deletes your drive with every file and its history, all agent keys, and your subscription, if you have one. This can't be undone.</p>
        <div><button className="danger" onClick={() => setDeleting(true)}>Delete account…</button></div>
      </section>}
      <p className="tiny">remoteSSD web · build {BUILD_ID} · {shellName}</p>
      {deleting && <DeleteAccount onClose={closeDelete} onDeleted={onDeleted} />}
    </div>
  );
}

// Someone with their own drive and team drives switches here: a new session in the other drive replaces this one.
function SwitchDrive({ drives, onSwitched }: { drives: Drives; onSwitched: () => void }) {
  const [working, setWorking] = useState(false);
  const pick = async (drive: string) => {
    setWorking(true);
    try { const r = await api.switchDrive(drive); session.save(r.session, r.account.email); onSwitched(); }
    catch (x) { toast(x instanceof ApiError ? x.message : "Couldn't switch drives"); setWorking(false); }
  };
  return (
    <label className="field">Switch drive
      <select value={drives.current} disabled={working} onChange={(e) => pick(e.target.value)} data-testid="drive-switch">
        {drives.drives.map((d) => <option key={d.drive} value={d.drive}>{d.role === "owner" ? "Your own drive" : `Team drive of ${d.owner}`}</option>)}
      </select>
    </label>
  );
}

function DeleteAccount({ onClose, onDeleted }: { onClose: () => void; onDeleted: () => void }) {
  const email = session.email || "";
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [stale, setStale] = useState(false); // the sign-in is too old: confirm by email instead
  const [sent, setSent] = useState(false);
  const match = typed.trim().toLowerCase() === email.toLowerCase() && !!email;

  const del = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!match) return;
    setBusy(true); setErr(null);
    try {
      await api.deleteAccount(typed.trim());
      session.clear(); onDeleted();
    } catch (x) {
      if (x instanceof ApiError && x.errno === "ESTALE") setStale(true);
      else setErr(x instanceof ApiError ? x.message : "Couldn't reach remoteSSD. Check your connection and try again.");
    } finally { setBusy(false); }
  };
  const sendLink = async () => {
    setBusy(true); setErr(null);
    try { await api.deleteLink(); setSent(true); }
    catch (x) { setErr(x instanceof ApiError ? x.message : "Couldn't reach remoteSSD. Check your connection and try again."); }
    finally { setBusy(false); }
  };

  if (stale) {
    return (
      <Modal title="Confirm it's you" onClose={onClose}>
        {sent ? (
          <p className="muted" data-testid="delete-link-sent">We sent a link to <b style={{ color: "var(--ink)" }}>{email}</b>. Open it within 15 minutes: it signs you in again and brings you back here to delete the account.</p>
        ) : (
          <p className="muted">Deleting the account needs a sign-in from the last 10 minutes. We'll email you a link that signs you in again and brings you back here.</p>
        )}
        {err && <div className="notice err" role="alert">{err}</div>}
        <div className="acts">
          <button onClick={onClose}>{sent ? "Close" : "Cancel"}</button>
          {!sent && <button className="primary" onClick={sendLink} disabled={busy}>{busy ? "Sending…" : "Email me a link"}</button>}
        </div>
      </Modal>
    );
  }
  return (
    <Modal title="Delete your account?" onClose={onClose}>
      <form className="stack" onSubmit={del}>
        <p className="muted">This deletes your drive, every file and its history, all agent keys and your subscription, if you have one. Agents and apps connected to the drive lose access at once. It can't be undone.</p>
        <label className="field"><span>Type <b style={{ overflowWrap: "anywhere", color: "var(--ink)" }}>{email}</b> to confirm</span>
          <input type="email" autoComplete="off" autoCapitalize="off" spellCheck={false} inputMode="email" value={typed}
            onChange={(e) => setTyped(e.target.value)} aria-label="Your email address" data-testid="delete-confirm" />
        </label>
        {err && <div className="notice err" role="alert">{err}</div>}
        <div className="acts">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="destructive" disabled={!match || busy}>{busy ? "Deleting…" : "Delete account"}</button>
        </div>
      </form>
    </Modal>
  );
}
