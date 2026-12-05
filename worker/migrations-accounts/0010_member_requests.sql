-- Lists of people an agent asked to add to a Team drive. Nothing changes until the drive's owner opens the
-- confirm link (the web app's /members?confirm=<id>) and confirms; a request is used once and expires.
CREATE TABLE IF NOT EXISTS member_requests (id TEXT PRIMARY KEY, drive TEXT NOT NULL, emails TEXT NOT NULL, by_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS member_requests_drive ON member_requests(drive, created);
