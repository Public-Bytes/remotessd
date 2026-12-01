// Plans as a config table. Prices live in billing/stripe-setup.mjs.
// ops = billed operations per calendar month (UTC); storage = bytes of file data.
// perSeat: both numbers are multiplied by the account's seats.
// Billing (src/billing.js) or POST /api/admin/plan sets an account's `plan` and `seats`; nothing here charges money.
const GB = 1e9;
export const PLANS = {
  free: { name: "Free", ops: 1_000_000, storage: 10 * GB, perSeat: false },
  personal: { name: "Personal", ops: 10_000_000, storage: 500 * GB, perSeat: false },
  team: { name: "Team", ops: 20_000_000, storage: 1000 * GB, perSeat: true },
};
// Only in dev mode: a tiny plan so tests can go over the limit cheaply.
const DEV_PLANS = { tiny: { name: "Tiny (dev test)", ops: 25, storage: 100_000, perSeat: false } };

export function planFor(env, plan) {
  return PLANS[plan] || (env.DEV === "1" && DEV_PLANS[plan]) || null;
}
export function limitsFor(env, plan, seats) {
  const known = planFor(env, plan);
  const p = known || PLANS.free;
  const n = p.perSeat ? Math.max(1, seats || 1) : 1;
  return { plan: known ? plan : "free", planName: p.name, seats: n, ops: p.ops * n, storage: p.storage * n };
}
