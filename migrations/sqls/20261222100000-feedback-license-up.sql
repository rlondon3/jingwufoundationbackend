-- Feedback license (rolls out 2027-01-01): members give first and last name,
-- art and years at registration (martial_art and experience already hold the
-- last two) and agree that feedback may be published with "First L., Art,
-- N years". The public name is derived when shown, never stored.
ALTER TABLE users ADD COLUMN first_name TEXT;
ALTER TABLE users ADD COLUMN last_name TEXT;
ALTER TABLE users ADD COLUMN feedback_consent BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN feedback_consent_at TIMESTAMPTZ;
-- The Terms version this member last accepted (also logged in terms_of_service)
ALTER TABLE users ADD COLUMN terms_version TEXT;
-- Set by an admin: this member's feedback is never published
ALTER TABLE users ADD COLUMN name_flagged BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE users u SET terms_version = t.version
FROM (
	SELECT DISTINCT ON (user_id) user_id, version
	FROM terms_of_service WHERE accepted AND revoked_at IS NULL
	ORDER BY user_id, accepted_at DESC
) t
WHERE t.user_id = u.id;

-- A testimonial published from a member's message: who wrote it (the
-- attribution is derived from their profile when shown), where it came from,
-- and the course page it is placed on (NULL = the general section only)
ALTER TABLE testimonials ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE testimonials ADD COLUMN source_type TEXT CHECK (source_type IN ('message'));
ALTER TABLE testimonials ADD COLUMN source_id INTEGER;
ALTER TABLE testimonials ADD COLUMN course_id INTEGER REFERENCES courses(id) ON DELETE SET NULL;
CREATE INDEX idx_testimonials_course ON testimonials(course_id) WHERE course_id IS NOT NULL;
CREATE INDEX idx_testimonials_source ON testimonials(source_type, source_id);

-- The one-time "updated Terms" email to members, so it is never sent twice
CREATE TABLE terms_update_emails (
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	terms_version TEXT NOT NULL,
	sent_at TIMESTAMPTZ,
	error TEXT,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (user_id, terms_version)
);
