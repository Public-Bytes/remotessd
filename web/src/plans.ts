// Plans as shown to people. The server enforces the limits (worker/src/plans.js); prices are set in Stripe
// (worker/billing/stripe-setup.mjs). "saves" is the docs/billing.md estimate of small saves over existing
// files a month: a save with its history costs about OPS_PER_SAVE operations.
export const OPS_PER_SAVE = 13;

export type Plan = { id: "free" | "starter" | "personal" | "team"; name: string; price: string; per: string; ops: number; storage: string; saves: string; blurb: string; perSeat?: boolean };

export const PLANS: Plan[] = [
  { id: "free", name: "Free", price: "$0", per: "", ops: 1_000_000, storage: "10 GB", saves: "75,000", blurb: "Try it with one drive." },
  { id: "starter", name: "Starter", price: "$5", per: "/ month", ops: 3_000_000, storage: "100 GB", saves: "230,000", blurb: "More room for one person." },
  { id: "personal", name: "Personal", price: "$15", per: "/ month", ops: 10_000_000, storage: "500 GB", saves: "750,000", blurb: "For one person and their agents." },
  { id: "team", name: "Team", price: "$40", per: "/ seat / month", ops: 20_000_000, storage: "1 TB", saves: "1.5 million", blurb: "Per seat, for teams sharing a drive.", perSeat: true },
];

type Paid = "starter" | "personal" | "team";
export const paidPlan = (id: string | null): Paid | null => (id === "starter" || id === "personal" || id === "team" ? id : null);

// Rounds a save count the way the plan table does: "about 74,000", "about 1.2 million".
export function aboutSaves(ops: number) {
  const n = Math.max(0, ops) / OPS_PER_SAVE;
  if (n >= 1e6) return `${(Math.round(n / 1e5) / 10).toLocaleString("en-US")} million`;
  const step = n >= 10_000 ? 1000 : n >= 1000 ? 100 : 1;
  return (Math.round(n / step) * step).toLocaleString("en-US");
}

// A plan chosen on the website (app.remotessd.com/?plan=team) survives the sign-in email, which may open
// in another tab, so it is kept in localStorage for an hour.
const INTENT = "remotessd_plan_intent";
export function capturePlanIntent() {
  const q = new URLSearchParams(location.search);
  const p = paidPlan(q.get("plan"));
  if (!q.has("plan") || location.pathname === "/billing") return;
  q.delete("plan");
  history.replaceState(null, "", location.pathname + (q.toString() ? "?" + q : ""));
  try { if (p) localStorage.setItem(INTENT, JSON.stringify({ p, t: Date.now() })); } catch { /* storage blocked */ }
}
export function takePlanIntent(): Paid | null {
  try {
    const v = JSON.parse(localStorage.getItem(INTENT) || "null");
    localStorage.removeItem(INTENT);
    return v && Date.now() - v.t < 3600_000 ? paidPlan(v.p) : null;
  } catch { return null; }
}
