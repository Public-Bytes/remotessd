-- Agent requests for more access (POST /api/join/widen): the agent key an approval adds a folder to, and
-- what that key reached when the request was made (shown on the approval page).
ALTER TABLE joins ADD COLUMN widen_key TEXT;
ALTER TABLE joins ADD COLUMN widen_from TEXT;
