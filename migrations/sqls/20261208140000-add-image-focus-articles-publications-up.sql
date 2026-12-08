/* Which part of the image stays in view when cards and banners crop it
   (CSS object-position "X% Y%"), as courses.thumbnail_focus */
ALTER TABLE resources ADD COLUMN thumbnail_focus VARCHAR(16) NOT NULL DEFAULT '50% 50%';
ALTER TABLE blog_posts ADD COLUMN banner_focus VARCHAR(16) NOT NULL DEFAULT '50% 50%';
