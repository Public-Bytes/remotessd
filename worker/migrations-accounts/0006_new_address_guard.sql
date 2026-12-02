-- Sign-up guard (src/email.js, emailGuard). new_addr marks emails to an address that had no account when
-- the email was asked for: only those count toward NEW_EMAIL_HOURLY and the per-network cap on emails to
-- new addresses, so people who already have an account never use up either. ip_hash is the SHA-256 of
-- the caller's IP (with a fixed prefix), never the IP itself; joins already has one.
ALTER TABLE links ADD COLUMN new_addr INTEGER NOT NULL DEFAULT 0;
ALTER TABLE links ADD COLUMN ip_hash TEXT;
ALTER TABLE joins ADD COLUMN new_addr INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS links_new ON links(created) WHERE new_addr=1;
CREATE INDEX IF NOT EXISTS links_new_ip ON links(ip_hash, created) WHERE new_addr=1;
CREATE INDEX IF NOT EXISTS joins_new ON joins(created) WHERE new_addr=1;
CREATE INDEX IF NOT EXISTS joins_new_ip ON joins(ip_hash, created) WHERE new_addr=1;
