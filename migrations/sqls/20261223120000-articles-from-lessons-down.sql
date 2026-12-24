DROP INDEX IF EXISTS blog_posts_source_lesson_unique;
ALTER TABLE blog_posts DROP COLUMN IF EXISTS source_lesson_id;
