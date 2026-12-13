/* A link shown with a playlist video, e.g. to the article it goes with */
ALTER TABLE playlist_videos ADD COLUMN IF NOT EXISTS link_url TEXT CHECK (link_url ~* '^https?://');
/* The link's button text; the dashboard says "Read more" when empty */
ALTER TABLE playlist_videos ADD COLUMN IF NOT EXISTS link_label VARCHAR(80);
