-- Accounts and one-time sign-in links. Keys and usage live in each drive's Durable Object.
CREATE TABLE IF NOT EXISTS accounts(
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  drive TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL DEFAULT 'free',
  seats INTEGER NOT NULL DEFAULT 1,
  region TEXT,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS links(
  hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS links_email ON links(email, created);
