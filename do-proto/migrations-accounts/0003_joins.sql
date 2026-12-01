-- Agent sign-up ("join"): a device-style flow. An agent asks for access for a person's email; the person
-- opens the emailed link, signs in and approves; the agent polls and gets an agent key once.
-- Secrets are stored only as SHA-256 hashes: the emailed link token, the agent's poll secret and the IP.
CREATE TABLE IF NOT EXISTS joins(
  id TEXT PRIMARY KEY,               -- join_id, given to the agent (not secret on its own)
  email TEXT NOT NULL,
  agent TEXT NOT NULL,               -- the name the agent gave, e.g. "Claude Code on laptop"
  code TEXT NOT NULL,                -- short code shown in the email, on the approval page and by the agent
  link_hash TEXT NOT NULL UNIQUE,    -- sha256 of the emailed link token
  poll_hash TEXT NOT NULL,           -- sha256 of the poll secret
  ip_hash TEXT,                      -- sha256 of the caller's IP, for the per-IP rate limit
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | denied | delivered
  link_used INTEGER NOT NULL DEFAULT 0,
  drive TEXT,                        -- set on approval
  folder TEXT,
  ro INTEGER NOT NULL DEFAULT 0,
  key_id TEXT,                       -- the agent key made on delivery
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS joins_email ON joins(email, created);
CREATE INDEX IF NOT EXISTS joins_ip ON joins(ip_hash, created);
