DELETE FROM media_videos WHERE source = 'cloudinary';
DROP INDEX IF EXISTS media_videos_video_url_key;
ALTER TABLE media_videos DROP CONSTRAINT IF EXISTS media_videos_source_fields_check;
ALTER TABLE media_videos DROP CONSTRAINT IF EXISTS media_videos_source_check;
ALTER TABLE media_videos ALTER COLUMN youtube_id SET NOT NULL;
ALTER TABLE media_videos DROP COLUMN IF EXISTS video_url;
ALTER TABLE media_videos DROP COLUMN IF EXISTS source;
