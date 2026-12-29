ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_course_or_resource;
-- Orders without a course would block NOT NULL again; leave it off if any exist
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM orders WHERE course_id IS NULL) THEN
		ALTER TABLE orders ALTER COLUMN course_id SET NOT NULL;
	END IF;
END $$;
