/* A playlist can belong to a Series (a course marked as a Series). The Series is
   the source: the playlist is just its video lessons, in the Series' order, kept
   in step automatically. Each such playlist video is tied to its lesson. */
ALTER TABLE playlists ADD COLUMN IF NOT EXISTS course_id INTEGER UNIQUE REFERENCES courses(id) ON DELETE SET NULL;
ALTER TABLE playlist_videos ADD COLUMN IF NOT EXISTS lesson_id INTEGER UNIQUE REFERENCES lessons(id) ON DELETE CASCADE;

/* An article placed after a playlist video stays where it is when that video goes,
   however it goes (deleted in the playlist, or its Series lesson deleted): it then
   follows the video before it, or goes to the start */
CREATE OR REPLACE FUNCTION playlist_video_keep_articles() RETURNS trigger AS $$
BEGIN
    UPDATE blog_posts SET playlist_after_video_id = (
        SELECT pv.id FROM playlist_videos pv
        WHERE pv.playlist_id = OLD.playlist_id AND pv.id <> OLD.id
          AND (pv.position, pv.id) < (OLD.position, OLD.id)
        ORDER BY pv.position DESC, pv.id DESC LIMIT 1)
    WHERE playlist_after_video_id = OLD.id;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS playlist_videos_keep_articles ON playlist_videos;
CREATE TRIGGER playlist_videos_keep_articles BEFORE DELETE ON playlist_videos
    FOR EACH ROW EXECUTE FUNCTION playlist_video_keep_articles();
