-- A profile save that didn't send is_admin wrote NULL, which "NOT is_admin"
-- filters (dashboard counts, members lists) silently left out
UPDATE users SET is_admin = FALSE WHERE is_admin IS NULL;
ALTER TABLE users ALTER COLUMN is_admin SET DEFAULT FALSE;
ALTER TABLE users ALTER COLUMN is_admin SET NOT NULL;
