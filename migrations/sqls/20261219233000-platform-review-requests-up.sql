-- Platform reviews come by request, like the course feedback trigger:
-- automatically after a number of finished lessons, or when the admin asks.
CREATE TABLE IF NOT EXISTS platform_review_settings (
	id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
	trigger_lessons INTEGER NOT NULL DEFAULT 0 CHECK (trigger_lessons >= 0),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO platform_review_settings (id) VALUES (1) ON CONFLICT DO NOTHING;

-- Extra questions (answers are private to the admin); the stars and the review itself are always asked
CREATE TABLE IF NOT EXISTS platform_review_questions (
	id SERIAL PRIMARY KEY,
	question_text TEXT NOT NULL,
	question_type VARCHAR(10) NOT NULL DEFAULT 'text' CHECK (question_type IN ('text', 'yes_no')),
	is_required BOOLEAN NOT NULL DEFAULT false,
	display_order INTEGER NOT NULL DEFAULT 0,
	is_active BOOLEAN NOT NULL DEFAULT true,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS platform_review_requests (
	id SERIAL PRIMARY KEY,
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	source VARCHAR(10) NOT NULL CHECK (source IN ('trigger', 'admin')),
	requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	snoozed_until TIMESTAMPTZ,
	completed_at TIMESTAMPTZ,
	review_id INTEGER REFERENCES reviews(id) ON DELETE SET NULL
);
-- One open request per member
CREATE UNIQUE INDEX IF NOT EXISTS platform_review_requests_open ON platform_review_requests (user_id) WHERE completed_at IS NULL;

CREATE TABLE IF NOT EXISTS platform_review_answers (
	id SERIAL PRIMARY KEY,
	review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
	question_id INTEGER NOT NULL REFERENCES platform_review_questions(id) ON DELETE CASCADE,
	response_text TEXT,
	response_boolean BOOLEAN,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	UNIQUE (review_id, question_id)
);
