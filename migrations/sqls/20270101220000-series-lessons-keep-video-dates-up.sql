-- Lessons made from a playlist's videos ("Turn into a Series") took the day
-- of the conversion as their date; give each the date its video came out.
-- Only lessons whose video is older than the lesson (made from the playlist)
-- and that have no date of their own are changed.
UPDATE lessons l
SET publish_at = pv.created_at
FROM playlist_videos pv
WHERE pv.lesson_id = l.id
  AND l.publish_at IS NULL
  AND pv.created_at < l.created_at;
