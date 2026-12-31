-- An article made from a course's article lesson (shared with Series Pass
-- members). The lesson is the source of its text; at most two per course,
-- drafts included (checked when saved). Deleting the lesson keeps the
-- article with its last text.
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS source_lesson_id INTEGER REFERENCES lessons(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS blog_posts_source_lesson_unique ON blog_posts(source_lesson_id) WHERE source_lesson_id IS NOT NULL;
