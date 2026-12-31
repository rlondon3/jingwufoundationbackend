DROP TABLE IF EXISTS membership_series_kept;
DROP TABLE IF EXISTS membership_series_picks;
ALTER TABLE lessons DROP COLUMN IF EXISTS publish_at;
ALTER TABLE courses DROP COLUMN IF EXISTS is_current;
