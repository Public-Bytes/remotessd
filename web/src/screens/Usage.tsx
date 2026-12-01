import { api } from "../api";
import { Link } from "../App";
import { fmtBytes, fmtNum, useAsync } from "../ui";

const monthName = (m: string) => new Date(m + "-01T00:00:00Z").toLocaleDateString([], { month: "long", year: "numeric", timeZone: "UTC" });
const dayName = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString([], { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

function Meter({ label, used, limit, fmt, note }: { label: string; used: number; limit: number; fmt: (n: number) => string; note: string }) {
  const pct = limit ? Math.min(100, (100 * used) / limit) : 0;
  return (
    <section className="card stack" aria-label={label}>
      <div className="muted small">{label}</div>
      <div className="row wrap" style={{ alignItems: "baseline" }}>
        <span className="stat">{fmt(used)}</span><span className="muted">of {fmt(limit)}</span>
        <span className="grow" /><span className="small muted">{pct < 1 && used > 0 ? "<1" : Math.round(pct)}%</span>
      </div>
      <div className={"bar big" + (pct >= 100 ? " over" : "")} role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}><i style={{ width: used > 0 ? `max(${pct}%, 6px)` : 0 }} /></div>
      <div className="tiny">{note}</div>
    </section>
  );
}

export function UsagePage() {
  const u = useAsync(() => api.usage(), []);
  const d = u.data;
  return (
    <div className="page">
      <div className="page-head"><h1>Usage</h1>{d && <span className="pill">{d.planName} plan{d.seats > 1 ? ` · ${d.seats} seats` : ""}</span>}</div>
      {u.error && <div className="notice err">{String(u.error.message || u.error)}</div>}
      {!d && !u.error && <div className="card"><div className="empty">Loading…</div></div>}
      {d && (
        <>
          {d.ops >= d.opsLimit && <div className="notice err">You've used this month's operations. Agents and mounts get “limit reached” until {dayName(d.resets)}. <Link to="/billing">Upgrade</Link> to continue now.</div>}
          <div className="grid2">
            <Meter label={`Operations in ${monthName(d.month)}`} used={d.ops} limit={d.opsLimit} fmt={fmtNum} note={`Resets on ${dayName(d.resets)}.`} />
            <Meter label="Storage" used={d.storageBytes} limit={d.storageLimit} fmt={fmtBytes} note="All file versions you can see now. History kept for undo isn't counted." />
          </div>
          <section className="card stack">
            <h2>What counts as an operation</h2>
            <p className="muted small">Each request that reaches your drive counts one, plus what it takes to serve: a stat, a listing or a small read is 1, a small save about 15 to 20 (it is stored with its history), a big file read 1 plus 1 per MB or so, an upload about 20 per MB. Cache hits on your computer and change-feed messages are free. Calls through MCP, the CLI, the Python SDK and the API always reach the drive, so each one counts.</p>
          </section>
          <div className="row wrap"><Link to="/billing" className="btn">See plans</Link><button className="ghost" onClick={u.reload}>Refresh</button></div>
        </>
      )}
    </div>
  );
}
