-- Team members: people the owner of a Team drive added by email. Each one signs in to that drive with their
-- own email; the owner counts as one seat, so a drive takes at most seats - 1 members.
CREATE TABLE IF NOT EXISTS members (drive TEXT NOT NULL, email TEXT NOT NULL, added INTEGER NOT NULL, PRIMARY KEY (drive, email));
CREATE INDEX IF NOT EXISTS members_email ON members(email);
