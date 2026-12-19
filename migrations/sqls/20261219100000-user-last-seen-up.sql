-- When a signed-in member last had the site open (a ping about once a minute),
-- for the admin's "online now" and "online today" counts
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_users_last_seen_at ON users (last_seen_at);
