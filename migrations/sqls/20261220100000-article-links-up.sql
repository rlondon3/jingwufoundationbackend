-- An article may belong to one playlist or one Series (a course marked as a Series); optional
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS linked_playlist_id INTEGER REFERENCES playlists(id) ON DELETE SET NULL;
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS linked_course_id INTEGER REFERENCES courses(id) ON DELETE SET NULL;
-- Its place in the playlist: after this video (moves with it when the videos are reordered); NULL = at the start
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS playlist_after_video_id INTEGER REFERENCES playlist_videos(id) ON DELETE SET NULL;
ALTER TABLE blog_posts DROP CONSTRAINT IF EXISTS blog_posts_one_link;
ALTER TABLE blog_posts ADD CONSTRAINT blog_posts_one_link CHECK (linked_playlist_id IS NULL OR linked_course_id IS NULL);
CREATE INDEX IF NOT EXISTS blog_posts_linked_playlist ON blog_posts (linked_playlist_id) WHERE linked_playlist_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS blog_posts_linked_course ON blog_posts (linked_course_id) WHERE linked_course_id IS NOT NULL;
