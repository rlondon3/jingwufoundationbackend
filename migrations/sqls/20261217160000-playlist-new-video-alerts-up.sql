/* When a playlist first went live: its videos count as new from then
   (a video added to a draft playlist is "new" when the playlist is published) */
ALTER TABLE playlists ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ;
UPDATE playlists SET published_at = created_at WHERE status = 'published' AND published_at IS NULL;

/* The last time the student opened the bell: videos after this are new to them */
ALTER TABLE users ADD COLUMN IF NOT EXISTS playlist_videos_seen_at TIMESTAMPTZ;
