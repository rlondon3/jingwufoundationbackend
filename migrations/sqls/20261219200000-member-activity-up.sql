-- What a member last opened (lessons and ebooks), for "pick up where you left off"
CREATE TABLE IF NOT EXISTS member_activity (
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	kind VARCHAR(10) NOT NULL CHECK (kind IN ('lesson', 'ebook')),
	ref_id INTEGER NOT NULL,
	opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (user_id, kind, ref_id)
);
CREATE INDEX IF NOT EXISTS member_activity_recent ON member_activity (user_id, kind, opened_at DESC);
