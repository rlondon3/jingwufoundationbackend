-- Reviews of the e-learning platform itself: a review with no course, one per member
CREATE UNIQUE INDEX IF NOT EXISTS reviews_user_platform_unique ON reviews (user_id) WHERE course_id IS NULL;
