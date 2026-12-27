-- New-address sign-ups per clock hour, one row per kind ('links' or 'joins') and hour. The NEW_EMAIL_HOURLY
-- cap reads and increments one row instead of counting the last hour's links rows on every request, which
-- read thousands of rows per sign-up during a burst and hit D1's per-database limit.
CREATE TABLE IF NOT EXISTS signup_counts (kind TEXT NOT NULL, hour INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (kind, hour));
-- New accounts made through Google or GitHub (links.new_addr=2) per network, for oauthGuard.
CREATE INDEX IF NOT EXISTS links_oauth_ip ON links(ip_hash, created) WHERE new_addr=2;
