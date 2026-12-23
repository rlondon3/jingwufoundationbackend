DELETE FROM reviews WHERE received_via IS NOT NULL;
DROP INDEX IF EXISTS reviews_user_platform_unique;
CREATE UNIQUE INDEX reviews_user_platform_unique ON reviews (user_id) WHERE course_id IS NULL;
ALTER TABLE reviews ALTER COLUMN rating SET NOT NULL;
ALTER TABLE reviews
  DROP COLUMN IF EXISTS added_by,
  DROP COLUMN IF EXISTS share_consent,
  DROP COLUMN IF EXISTS author_name,
  DROP COLUMN IF EXISTS received_on,
  DROP COLUMN IF EXISTS received_via;
