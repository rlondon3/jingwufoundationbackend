DROP TRIGGER IF EXISTS playlist_videos_keep_articles ON playlist_videos;
DROP FUNCTION IF EXISTS playlist_video_keep_articles();
ALTER TABLE playlist_videos DROP COLUMN IF EXISTS lesson_id;
ALTER TABLE playlists DROP COLUMN IF EXISTS course_id;
