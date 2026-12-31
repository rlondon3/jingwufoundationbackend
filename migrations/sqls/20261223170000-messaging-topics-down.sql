ALTER TABLE messages DROP COLUMN IF EXISTS source;
ALTER TABLE users DROP COLUMN IF EXISTS messaging_restricted_at, DROP COLUMN IF EXISTS messaging_restricted_reason;
