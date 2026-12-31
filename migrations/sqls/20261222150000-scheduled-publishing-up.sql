-- A time set ahead for publishing (and, for news, emailing as a newsletter)
ALTER TABLE news ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;
ALTER TABLE news ADD COLUMN IF NOT EXISTS scheduled_email BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;
-- A playlist video stays hidden from students until this time
ALTER TABLE playlist_videos ADD COLUMN IF NOT EXISTS publish_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_news_scheduled_at ON news(scheduled_at) WHERE scheduled_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_blog_posts_scheduled_at ON blog_posts(scheduled_at) WHERE scheduled_at IS NOT NULL;
