-- The Series being taught now (a Series can be current again when it's revisited)
ALTER TABLE courses ADD COLUMN IF NOT EXISTS is_current BOOLEAN NOT NULL DEFAULT false;

-- A lesson stays closed to students until this time (weekly releases)
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS publish_at TIMESTAMPTZ;

-- Monthly Series Pass: the one Series a member has open. Switching is
-- allowed once a month (a month after picked_at); the Series left closes.
CREATE TABLE IF NOT EXISTS membership_series_picks (
	user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
	course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
	picked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Series a monthly member switched away from: what was released up to
-- closed_at stays open to them; lessons released later wait until they pick
-- the Series again (which removes the row)
CREATE TABLE IF NOT EXISTS membership_series_kept (
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
	closed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (user_id, course_id)
);

-- Playlists already turned into a Series: a video still scheduled keeps its
-- date, now on its lesson (the playlist copies the lesson's from here on)
UPDATE lessons l SET publish_at = pv.publish_at
FROM playlist_videos pv
WHERE pv.lesson_id = l.id AND pv.publish_at > NOW() AND l.publish_at IS NULL;
