import { useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { inShell, openExternal } from "../shell";
import { Icon, fmtNum, toast, useAsync } from "../ui";

// Plans as shown to people. Limits come from the server; prices are set in Stripe (do-proto/billing/stripe-setup.mjs).
const PLANS = [
  { id: "free", name: "Free", price: "$0", per: "", ops: 1_000_000, storage: "10 GB", blurb: "Try it with one drive." },
  { id: "personal", name: "Personal", price: "$15", per: "/ month", ops: 10_000_000, storage: "500 GB", blurb: "For one person and their agents." },
  { id: "team", name: "Team", price: "$40", per: "/ seat / month", ops: 20_000_000, storage: "1 TB", blurb: "Per seat, for teams sharing a drive.", perSeat: true },
];

// Checkout and the billing portal are Stripe pages. In the shells they open in the system browser; in a
// browser they open in this tab and come back to /billing.
const go = (url: string) => (inShell ? openExternal(url) : location.assign(url));
const day = (iso: string) => new Date(iso).toLocaleDateString([], { month: "long", day: "numeric", year: "numeric" });
// "Not available": the routes aren't deployed (404), or Stripe isn't set up on this deployment (503).
const unavailable = (e: unknown) => e instanceof ApiError && [404, 501, 503].includes(e.status);

export function BillingPage() {
  const b = useAsync(() => api.billing(), []);
  const cfg = useAsync(() => api.config(), []);
  const usage = useAsync(() => api.usage(), []);
  const [seats, setSeats] = useState(2);
  const [working, setWorking] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [payDown, setPayDown] = useState(false);
  const routesMissing = unavailable(b.error);
  const cantPay = routesMissing || payDown || cfg.data?.billing === false;
  const current = b.data?.plan || usage.data?.plan || "free";

  useEffect(() => { // back from Stripe Checkout
    const q = new URLSearchParams(location.search);
    if (q.get("ok")) { toast("Thanks! Your plan updates in a few seconds."); history.replaceState(null, "", "/billing"); setTimeout(b.reload, 4000); }
  }, []);

  const act = async (what: string, f: () => Promise<{ url: string }>) => {
    setWorking(what); setErr(null);
    try { go((await f()).url); }
    catch (e) {
      if (unavailable(e)) setPayDown(true);
      else setErr(e instanceof ApiError ? e.message : "Couldn't reach billing. Try again.");
    } finally { setWorking(null); }
  };

  return (
    <div className="page">
      <div className="page-head"><h1>Billing</h1></div>
      {routesMissing ? null : b.error ? (
        <div className="notice err">Couldn't load billing: {String(b.error.message || b.error)} <button className="ghost" onClick={b.reload}>Retry</button></div>
      ) : !b.data ? (
        <div className="card"><div className="empty">Loading…</div></div>
      ) : (
        <section className="card stack">
          <div className="row wrap">
            <div className="grow">
              <div className="muted small">Current plan</div>
              <div className="stat">{b.data.planName || PLANS.find((p) => p.id === b.data!.plan)?.name || b.data.plan}{b.data.seats > 1 ? ` · ${b.data.seats} seats` : ""}</div>
              <div className="small muted">
                {b.data.status === "none" ? "No subscription" : `Subscription ${b.data.status.replace(/_/g, " ")}`}
                {b.data.renews ? ` · renews ${day(b.data.renews)}` : ""}{b.data.endsAt ? ` · ends ${day(b.data.endsAt)}` : ""}
              </div>
            </div>
            {b.data.canManage && <button onClick={() => act("portal", api.portal)} disabled={!!working || cantPay}>{working === "portal" ? "Opening…" : "Manage billing"}</button>}
          </div>
          {b.data.paymentFailed && <div className="notice err">The last payment failed. Update your card in Manage billing to keep your plan.</div>}
        </section>
      )}
      {cantPay && (
        <div className="card stack" data-testid="billing-unavailable">
          <div className="row"><Icon n="card" /><h2>Billing isn't available yet</h2></div>
          <p className="muted">Paid plans can't be bought on this deployment yet. You're on the {b.data?.planName || usage.data?.planName || "Free"} plan, and your drive keeps working within its limits.</p>
        </div>
      )}
      {err && <div className="notice err">{err}</div>}
      <div className="plans">
        {PLANS.map((p) => (
          <div key={p.id} className={"plan" + (current === p.id ? " cur" : "")}>
            <div className="row"><h2 className="grow">{p.name}</h2>{current === p.id && <span className="pill ok">Current</span>}</div>
            <div><span className="price">{p.price}</span> <span className="muted small">{p.per}</span></div>
            <div className="small muted">{p.blurb}</div>
            <div className="small">{fmtNum(p.ops)} operations a month{p.perSeat ? " per seat" : ""}<br />{p.storage} storage{p.perSeat ? " per seat" : ""}</div>
            {p.perSeat && current !== p.id && !cantPay && (
              <label className="field">Seats<input type="number" min={1} max={1000} value={seats} onChange={(e) => setSeats(Math.max(1, Math.round(Number(e.target.value)) || 1))} /></label>
            )}
            {p.id !== "free" && current !== p.id && (
              b.data?.canManage && current !== "free"
                ? <button disabled={!!working || cantPay} onClick={() => act("portal", api.portal)}>Change in Manage billing</button>
                : <button className="primary" disabled={cantPay || !!working} onClick={() => act(p.id, () => api.checkout(p.id, p.perSeat ? seats : 1))}>
                    {working === p.id ? "Opening checkout…" : `Upgrade to ${p.name}`}
                  </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
