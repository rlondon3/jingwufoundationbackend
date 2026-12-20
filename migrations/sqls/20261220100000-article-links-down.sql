ALTER TABLE blog_posts DROP CONSTRAINT IF EXISTS blog_posts_one_link;
ALTER TABLE blog_posts DROP COLUMN IF EXISTS playlist_after_video_id;
ALTER TABLE blog_posts DROP COLUMN IF EXISTS linked_playlist_id;
ALTER TABLE blog_posts DROP COLUMN IF EXISTS linked_course_id;
