-- Stripe billing. One row per account that has ever started a checkout. accounts.plan/seats stay the source of
-- truth for limits; this table records where they came from.
CREATE TABLE IF NOT EXISTS billing(
  account TEXT PRIMARY KEY REFERENCES accounts(id),
  customer TEXT UNIQUE,              -- Stripe customer ID (cus_...)
  subscription TEXT,                 -- current Stripe subscription ID (sub_...)
  plan TEXT,                         -- plan applied from the subscription (free when it ended)
  seats INTEGER,
  status TEXT,                       -- Stripe subscription status
  period_end INTEGER,                -- unix seconds: next renewal, or when a cancelled plan ends
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  payment_failed INTEGER,            -- ms: last failed payment, cleared when the subscription is active again
  updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS billing_subscription ON billing(subscription);
-- Stripe event IDs already applied, so a replayed or repeated event changes nothing.
CREATE TABLE IF NOT EXISTS stripe_events(
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  received INTEGER NOT NULL
);
