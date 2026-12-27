import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { inShell, openExternal } from "../shell";
import { Icon, fmtNum, toast, useAsync } from "../ui";
import { OPS_PER_SAVE, PLANS, paidPlan } from "../plans";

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
  // ?plan=starter|personal|team, from the website's pricing: start that checkout, or point at the plan.
  const [wanted, setWanted] = useState(() => paidPlan(new URLSearchParams(location.search).get("plan")));
  const seatsRef = useRef<HTMLInputElement>(null);

  useEffect(() => { // back from Stripe Checkout
    const q = new URLSearchParams(location.search);
    if (q.get("ok")) { toast("Thanks! Your plan updates in a few seconds."); history.replaceState(null, "", "/billing"); setTimeout(b.reload, 4000); }
  }, []);

  useEffect(() => {
    if (!wanted || (!b.data && !b.error) || (!cfg.data && !cfg.error)) return;
    history.replaceState(null, "", "/billing");
    const p = PLANS.find((x) => x.id === wanted)!;
    if (current === wanted) { toast(`You're already on ${p.name}.`); setWanted(null); }
    // A shell opens checkout in the system browser, which needs a click; a browser tab can go there at once.
    else if (cantPay || current !== "free" || (inShell && !p.perSeat)) document.getElementById("plan-" + wanted)?.scrollIntoView({ block: "center" });
    else if (!p.perSeat) { setWanted(null); act(p.id, () => api.checkout(p.id, 1)); }
    else { seatsRef.current?.scrollIntoView({ block: "center" }); seatsRef.current?.focus(); }
  }, [wanted, b.data, b.error, cfg.data, cfg.error]);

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
              <div className="plan-name">{b.data.planName || PLANS.find((p) => p.id === b.data!.plan)?.name || b.data.plan}{b.data.seats > 1 ? ` · ${b.data.seats} seats` : ""}</div>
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
      {wanted === "team" && current === "free" && !cantPay && <div className="notice">Choose how many seats you need, then click Upgrade to Team.</div>}
      <div className="plans">
        {PLANS.map((p) => (
          <div key={p.id} id={"plan-" + p.id} className={"plan" + (current === p.id ? " cur" : wanted === p.id ? " want" : "")}>
            <div className="row"><h2 className="grow">{p.name}</h2>{current === p.id && <span className="pill ok">Current</span>}</div>
            <div><span className="price">{p.price}</span> <span className="muted small">{p.per}</span></div>
            <div className="small muted">{p.blurb}</div>
            <div className="plan-gets">
              <div><b>{p.storage}</b> storage{p.perSeat ? " per seat" : ""}</div>
              <div>About <b>{p.saves}</b> saves a month{p.perSeat ? " per seat" : ""}</div>
            </div>
            <div className="tiny">{fmtNum(p.ops)} operations a month{p.perSeat ? " per seat" : ""}</div>
            {p.perSeat && current !== p.id && !cantPay && (
              <label className="field">Seats<input ref={seatsRef} type="number" min={1} max={1000} value={seats} onChange={(e) => setSeats(Math.max(1, Math.round(Number(e.target.value)) || 1))} /></label>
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
      <p className="tiny">A save is a small change to an existing file, kept with its history; each costs about {OPS_PER_SAVE} operations. Stats, listings and small reads are 1 operation each, and reads answered from a mounted drive's local cache are free.</p>
    </div>
  );
}
