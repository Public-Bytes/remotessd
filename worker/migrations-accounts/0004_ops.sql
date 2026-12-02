-- Operator counters, one row per hour (hour = unix ms / 3,600,000). Columns are summed by src/obs.js.
CREATE TABLE IF NOT EXISTS ops_hourly(
  hour INTEGER PRIMARY KEY,
  requests REAL NOT NULL DEFAULT 0,      -- Worker requests
  errors REAL NOT NULL DEFAULT 0,        -- answers with status 500 and up, and uncaught exceptions
  refusals REAL NOT NULL DEFAULT 0,      -- answers with status 400 to 499
  busy REAL NOT NULL DEFAULT 0,          -- ECONFLICT and EBUSY answers (EBUSY on the mount)
  quota REAL NOT NULL DEFAULT 0,         -- EQUOTA, ENOSPC and ELIMIT answers
  emails REAL NOT NULL DEFAULT 0,        -- emails handed to the sender
  accounts REAL NOT NULL DEFAULT 0,      -- new accounts
  clones REAL NOT NULL DEFAULT 0,        -- clone jobs started
  clone_fail REAL NOT NULL DEFAULT 0,    -- clone jobs that failed
  webhooks REAL NOT NULL DEFAULT 0,      -- Stripe webhook calls
  webhook_fail REAL NOT NULL DEFAULT 0,  -- Stripe webhook calls answered with an error
  alarm_fail REAL NOT NULL DEFAULT 0,    -- drive alarms that threw
  ops REAL NOT NULL DEFAULT 0,           -- operations billed to drives
  rows_written REAL NOT NULL DEFAULT 0,  -- Durable Object SQLite rows written
  rows_read REAL NOT NULL DEFAULT 0,     -- Durable Object SQLite rows read
  r2_a REAL NOT NULL DEFAULT 0,          -- R2 class A calls (writes, lists) made by drives
  r2_b REAL NOT NULL DEFAULT 0,          -- R2 class B calls (reads, heads) made by drives
  alerts REAL NOT NULL DEFAULT 0         -- alert emails sent
);
-- Each drive's latest storage and month's operations, written with its usage. Storage totals and top
-- drives come from here.
CREATE TABLE IF NOT EXISTS drive_usage(
  drive TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL DEFAULT 0,
  month TEXT,
  ops REAL NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL
);
-- When each alert was last sent, for the alert rate limit.
CREATE TABLE IF NOT EXISTS ops_alerts(
  name TEXT PRIMARY KEY,
  sent INTEGER NOT NULL,
  value REAL
);
-- Account deletions (erasure requests). No email address: only its salted hash, as proof of erasure.
CREATE TABLE IF NOT EXISTS deletions(
  drive TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  email_id TEXT NOT NULL,
  requested INTEGER NOT NULL,
  objects INTEGER NOT NULL DEFAULT 0,
  finished INTEGER
);
