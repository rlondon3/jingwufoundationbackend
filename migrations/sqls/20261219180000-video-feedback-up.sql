-- Yearly Series Pass: one practice video a month for the instructor's review
-- (calendar month, Pacific). The member sends a YouTube link or uploads (private
-- Cloudinary, up to 5 minutes); the instructor replies with text and a video
-- (link or upload) and can delete the member's video once watched.
CREATE TABLE IF NOT EXISTS video_feedback (
	id SERIAL PRIMARY KEY,
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	month CHAR(7) NOT NULL,
	youtube_url TEXT,
	video_id TEXT,           -- private Cloudinary public_id
	video_format VARCHAR(10),
	duration_seconds NUMERIC(7, 2),
	note TEXT,
	video_deleted_at TIMESTAMPTZ,
	reply_text TEXT,
	reply_youtube_url TEXT,
	reply_video_id TEXT,
	reply_video_format VARCHAR(10),
	replied_at TIMESTAMPTZ,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	UNIQUE (user_id, month),
	CHECK (youtube_url IS NOT NULL OR video_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS video_feedback_waiting ON video_feedback (created_at) WHERE replied_at IS NULL;
