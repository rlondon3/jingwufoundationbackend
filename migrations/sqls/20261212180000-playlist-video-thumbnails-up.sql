/* Playlist thumbnails: which moment of the video the still is taken from.
   2 seconds in by default, where the title card is. */
ALTER TABLE playlist_videos ADD COLUMN IF NOT EXISTS thumb_offset NUMERIC(8,2) NOT NULL DEFAULT 2 CHECK (thumb_offset >= 0);
/* Length in seconds of the uploaded video, so a still can't be asked for past the end */
ALTER TABLE playlist_videos ADD COLUMN IF NOT EXISTS duration NUMERIC(10,2);
