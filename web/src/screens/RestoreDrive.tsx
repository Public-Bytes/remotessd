import { useEffect, useRef, useState } from "react";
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
  const [when, setWhen] = useState(() => local(Date.now() - 3600_000).slice(0, 16) + ":00");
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
          <WhenPicker value={when} onChange={setWhen} />
          {/* The same value as text, for keyboard entry by scripts and screen readers ("2026-12-04T16:44:00"). */}
          <input className="sr" aria-label="Date and time as text" value={when} onChange={(e) => setWhen(e.target.value)} data-testid="restore-time" />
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

// Date and time picker in the app's own style (the browser's datetime-local popup can't be styled): a button
// that opens a month calendar limited to the last 30 days, hour/minute/second fields and quick choices.
// value and onChange use the datetime-local text format in local time, "YYYY-MM-DDTHH:MM:SS".
const pad = (n: number) => String(n).padStart(2, "0");
const toText = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
function WhenPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const cur = Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)) : new Date();
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(() => new Date(cur.getFullYear(), cur.getMonth(), 1));
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away); document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  const now = new Date(), first = new Date(now.getTime() - 30 * 86400_000);
  const oldest = new Date(first.getFullYear(), first.getMonth(), first.getDate());
  const set = (d: Date) => onChange(toText(d));
  const withTime = (h: number, m: number, s: number) => { const d = new Date(cur); d.setHours(h, m, s); set(d); };
  const pickDay = (d: Date) => { const n = new Date(d); n.setHours(cur.getHours(), cur.getMinutes(), cur.getSeconds()); set(n > now ? now : n); };
  const start = new Date(month); start.setDate(1 - start.getDay());
  const days = Array.from({ length: 42 }, (_, i) => { const d = new Date(start); d.setDate(start.getDate() + i); return d; });
  const canPrev = month > oldest, canNext = new Date(month.getFullYear(), month.getMonth() + 1, 1) <= now;
  const label = cur.toLocaleString([], { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });
  const hours = Array.from({ length: 24 }, (_, h) => ({ h, text: new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric" }) }));
  const sixty = Array.from({ length: 60 }, (_, i) => i);
  const quick: [string, number][] = [["1 hour ago", 3600_000], ["1 day ago", 86400_000], ["1 week ago", 7 * 86400_000]];
  return (
    <div className="when" ref={box}>
      <button type="button" className="when-btn" onClick={() => setOpen(!open)} aria-expanded={open} data-testid="restore-when">
        <span>{label}</span><Icon n="history" />
      </button>
      {open && (
        <div className="when-pop" role="dialog" aria-label="Choose a date and time">
          <div className="when-quick">{quick.map(([t, ago]) => (
            <button type="button" key={t} onClick={() => { const d = new Date(Date.now() - ago); set(d); setMonth(new Date(d.getFullYear(), d.getMonth(), 1)); }}>{t}</button>))}
          </div>
          <div className="when-head">
            <button type="button" className="icon ghost" aria-label="Previous month" disabled={!canPrev} onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}><Icon n="back" /></button>
            <b>{month.toLocaleDateString([], { month: "long", year: "numeric" })}</b>
            <button type="button" className="icon ghost when-next" aria-label="Next month" disabled={!canNext} onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}><Icon n="back" /></button>
          </div>
          <div className="when-grid">
            {["S", "M", "T", "W", "T", "F", "S"].map((d, i) => <span key={i} className="when-dow">{d}</span>)}
            {days.map((d) => {
              const off = d < oldest || d > now, other = d.getMonth() !== month.getMonth();
              return <button type="button" key={dayKey(d)} disabled={off} onClick={() => pickDay(d)}
                className={"when-day" + (dayKey(d) === dayKey(cur) ? " on" : "") + (dayKey(d) === dayKey(now) ? " today" : "") + (other ? " other" : "")}>{d.getDate()}</button>;
            })}
          </div>
          <div className="when-time">
            <select aria-label="Hour" value={cur.getHours()} onChange={(e) => withTime(+e.target.value, cur.getMinutes(), cur.getSeconds())}>{hours.map(({ h, text }) => <option key={h} value={h}>{text}</option>)}</select>
            <select aria-label="Minute" value={cur.getMinutes()} onChange={(e) => withTime(cur.getHours(), +e.target.value, cur.getSeconds())}>{sixty.map((m) => <option key={m} value={m}>{pad(m)} min</option>)}</select>
            <select aria-label="Second" value={cur.getSeconds()} onChange={(e) => withTime(cur.getHours(), cur.getMinutes(), +e.target.value)}>{sixty.map((s) => <option key={s} value={s}>{pad(s)} s</option>)}</select>
          </div>
          <div className="when-foot"><button type="button" className="primary" onClick={() => setOpen(false)}>Done</button></div>
        </div>
      )}
    </div>
  );
}
