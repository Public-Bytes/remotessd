import { useState } from "react";
import { drive, ApiError } from "../api";
import { Icon, Modal } from "../ui";

// Whole-drive point-in-time restore, with an undo. The undo bookmark is kept in this browser so the
// button survives a reload.
const UNDO = "rssd-restore-undo";
type Done = { undo: string; at: number | null; how: string; exact: boolean; asked: number };
const load = (): Done | null => { try { return JSON.parse(localStorage.getItem(UNDO) || "null"); } catch { return null; } };
const keep = (d: Done | null) => { try { d ? localStorage.setItem(UNDO, JSON.stringify(d)) : localStorage.removeItem(UNDO); } catch { /* private mode */ } };

// <input type="datetime-local"> works in local time without a zone.
const local = (ms: number) => { const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000); return d.toISOString().slice(0, 16); };
const fmt = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
const msg = (x: unknown) => x instanceof ApiError ? x.message : "Couldn't reach remoteSSD. Check your connection and try again.";

export function RestoreDrive() {
  const [when, setWhen] = useState(() => local(Date.now() - 3600_000));
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(load);
  const [undone, setUndone] = useState(false);
  const t = Date.parse(when);
  const valid = Number.isFinite(t) && t <= Date.now() && t > Date.now() - 30 * 86400_000;

  const restore = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await drive.restore({ t });
      const d = { undo: r.undo, at: r.at, how: r.how, exact: r.exact, asked: t };
      keep(d); setDone(d); setUndone(false); setConfirm(false);
    } catch (x) { setErr(msg(x)); } finally { setBusy(false); }
  };
  const undo = async () => {
    if (!done) return;
    setBusy(true); setErr(null);
    try { await drive.restore({ bookmark: done.undo }); keep(null); setDone(null); setUndone(true); }
    catch (x) { setErr(msg(x)); } finally { setBusy(false); }
  };

  return (
    <section className="card stack" data-testid="restore-drive">
      <h2>Restore drive to a point in time</h2>
      <p className="muted small">Rolls every file and folder back to how they were at a moment in the last 30 days. Agent keys and usage stay as they are now. You can undo it.</p>
      {done ? (
        <div className="notice ok" role="status" data-testid="restore-done">
          Restored to {fmt(done.asked)}.{done.how === "approximate" ? " That is before the drive's first exact restore point, so the time is approximate." : done.exact ? "" : " Changes less than a second apart around that time were left out."}
        </div>
      ) : undone ? <div className="notice ok" role="status" data-testid="restore-undone">The restore was undone: the drive is back as it was before it.</div> : null}
      {err && <div className="notice err" role="alert">{err}</div>}
      <div className="row wrap">
        <label className="field grow" style={{ minWidth: 200, maxWidth: 360 }}><span>Date and time (your local time)</span>
          <input type="datetime-local" step="1" value={when} min={local(Date.now() - 30 * 86400_000)} max={local(Date.now())}
            onChange={(e) => setWhen(e.target.value)} data-testid="restore-time" />
        </label>
      </div>
      <div className="row wrap">
        <button onClick={() => setConfirm(true)} disabled={!valid || busy} data-testid="restore-open"><Icon n="undo" />Restore drive…</button>
        {done && <button onClick={undo} disabled={busy} data-testid="restore-undo">{busy ? "Undoing…" : "Undo restore"}</button>}
      </div>
      {confirm && (
        <Modal title="Restore the whole drive?" onClose={() => setConfirm(false)}>
          <p className="muted">Every file and folder goes back to how it was at <b style={{ color: "var(--ink)" }}>{fmt(t)}</b>. Changes made after that are rolled away until you undo. Apps and agents writing right now may see one failed request and retry.</p>
          {err && <div className="notice err" role="alert">{err}</div>}
          <div className="acts">
            <button onClick={() => setConfirm(false)}>Cancel</button>
            <button className="destructive" onClick={restore} disabled={busy} data-testid="restore-confirm">{busy ? "Restoring…" : "Restore drive"}</button>
          </div>
        </Modal>
      )}
    </section>
  );
}
