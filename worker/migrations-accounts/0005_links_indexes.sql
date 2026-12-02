-- Sign-in requests delete expired links (WHERE expires<?) and the sign-up guard counts recent links
-- (WHERE created>?). Without these indexes both scan the whole table on every sign-in request, which
-- under a burst of sign-ups is most of the database's work.
CREATE INDEX IF NOT EXISTS links_expires ON links(expires);
CREATE INDEX IF NOT EXISTS links_created ON links(created);
