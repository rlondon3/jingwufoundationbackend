/* Lesson videos uploaded to Cloudinary play from a private copy through
   links that expire (like playlist videos). private_source is the
   content_url the copy was made from: when content_url changes, a new copy
   is made and the old one deleted. */
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS private_id VARCHAR(255);
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS private_format VARCHAR(10);
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS private_source VARCHAR(500);
