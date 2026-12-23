-- E-learning feedback the admin received directly (email, text, in person...)
-- and adds by hand. Member-written reviews have received_via NULL.
ALTER TABLE reviews
  ADD COLUMN IF NOT EXISTS received_via TEXT CHECK (received_via IN ('email', 'text', 'in_person', 'phone', 'social', 'other')),
  ADD COLUMN IF NOT EXISTS received_on DATE,
  ADD COLUMN IF NOT EXISTS author_name TEXT,
  ADD COLUMN IF NOT EXISTS share_consent BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS added_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
-- Feedback received directly may come without stars
ALTER TABLE reviews ALTER COLUMN rating DROP NOT NULL;
-- One review per member still applies to the ones they write themselves
DROP INDEX IF EXISTS reviews_user_platform_unique;
CREATE UNIQUE INDEX reviews_user_platform_unique ON reviews (user_id) WHERE course_id IS NULL AND received_via IS NULL;
