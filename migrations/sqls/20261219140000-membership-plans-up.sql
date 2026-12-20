-- Series Pass plans: monthly (NULL means monthly, as every Pass before this was) or yearly
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan VARCHAR(10);

-- A course the Pass opened only partly: how many modules (in order) are released.
-- NULL = the whole course
ALTER TABLE user_courses ADD COLUMN IF NOT EXISTS membership_modules INTEGER;

-- Monthly members choose one course at a time; it releases a module a month.
-- Courses chosen before keep what they released.
CREATE TABLE IF NOT EXISTS membership_course_choices (
	id SERIAL PRIMARY KEY,
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
	released_modules INTEGER NOT NULL DEFAULT 1,
	-- When the next module opens; NULL while paused (no active monthly Pass)
	next_release_at TIMESTAMPTZ,
	is_current BOOLEAN NOT NULL DEFAULT true,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	UNIQUE (user_id, course_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS membership_course_choices_one_current
	ON membership_course_choices (user_id) WHERE is_current;

-- Each switch from one chosen course to another (3 allowed in 12 months)
CREATE TABLE IF NOT EXISTS membership_course_switches (
	id SERIAL PRIMARY KEY,
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	from_course_id INTEGER,
	to_course_id INTEGER,
	switched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS membership_course_switches_user ON membership_course_switches (user_id, switched_at);
