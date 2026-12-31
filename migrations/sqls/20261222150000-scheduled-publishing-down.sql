ALTER TABLE playlist_videos DROP COLUMN IF EXISTS publish_at;
ALTER TABLE blog_posts DROP COLUMN IF EXISTS scheduled_at;
ALTER TABLE news DROP COLUMN IF EXISTS scheduled_email;
ALTER TABLE news DROP COLUMN IF EXISTS scheduled_at;
