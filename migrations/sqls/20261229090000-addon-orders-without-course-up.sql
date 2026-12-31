-- A book or other paid publication bought in the app doesn't need to be tied
-- to a course (access comes from orders.resource_id). Course orders still have one.
ALTER TABLE orders ALTER COLUMN course_id DROP NOT NULL;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_course_or_resource;
ALTER TABLE orders ADD CONSTRAINT orders_course_or_resource CHECK (course_id IS NOT NULL OR resource_id IS NOT NULL) NOT VALID;
