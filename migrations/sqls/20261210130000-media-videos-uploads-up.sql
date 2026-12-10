/* Media videos can be uploaded to Cloudinary as well as linked from YouTube */
ALTER TABLE media_videos ADD COLUMN IF NOT EXISTS source VARCHAR(16) NOT NULL DEFAULT 'youtube';
ALTER TABLE media_videos ADD COLUMN IF NOT EXISTS video_url TEXT;
ALTER TABLE media_videos ALTER COLUMN youtube_id DROP NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'media_videos_source_check') THEN
        ALTER TABLE media_videos ADD CONSTRAINT media_videos_source_check
            CHECK (source IN ('youtube', 'cloudinary'));
    END IF;
    /* Each source has what it needs to play */
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'media_videos_source_fields_check') THEN
        ALTER TABLE media_videos ADD CONSTRAINT media_videos_source_fields_check
            CHECK ((source = 'youtube' AND youtube_id IS NOT NULL)
                OR (source = 'cloudinary' AND video_url IS NOT NULL));
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS media_videos_video_url_key
    ON media_videos (video_url) WHERE video_url IS NOT NULL;
