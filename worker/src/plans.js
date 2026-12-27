// Plans as a config table. Prices live in billing/stripe-setup.mjs.
// ops = billed operations per calendar month (UTC); storage = bytes of file data; index = most bytes of
// the drive's SQLite index (names, folders, small files), which costs 13 times what R2 storage does.
// perSeat: ops and storage are multiplied by the account's seats (a drive's index is one Durable Object).
// Billing (src/billing.js) or POST /api/admin/plan sets an account's `plan` and `seats`; nothing here charges money.
const GB = 1e9;
export const PLANS = {
  free: { name: "Free", ops: 1_000_000, storage: 10 * GB, index: 0.5 * GB, perSeat: false },
  starter: { name: "Starter", ops: 3_000_000, storage: 100 * GB, index: 0.5 * GB, perSeat: false },
  personal: { name: "Personal", ops: 10_000_000, storage: 500 * GB, index: 1 * GB, perSeat: false },
  team: { name: "Team", ops: 20_000_000, storage: 1000 * GB, index: 8 * GB, perSeat: true },
};
// Only in dev mode: a tiny plan so tests can go over the limit cheaply (signing up a new drive already
// writes rows worth about 50 operations).
const DEV_PLANS = { tiny: { name: "Tiny (dev test)", ops: 200, storage: 100_000, index: 4 * 1024 * 1024, perSeat: false } };

export function planFor(env, plan) {
  return PLANS[plan] || (env.DEV === "1" && DEV_PLANS[plan]) || null;
}
export function limitsFor(env, plan, seats) {
  const known = planFor(env, plan);
  const p = known || PLANS.free;
  const n = p.perSeat ? Math.max(1, seats || 1) : 1;
  return { plan: known ? plan : "free", planName: p.name, seats: n, ops: p.ops * n, storage: p.storage * n, index: p.index };
}
