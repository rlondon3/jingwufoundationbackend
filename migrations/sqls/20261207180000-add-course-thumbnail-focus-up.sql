/* Which part of the thumbnail stays in view when cards and the banner crop it (CSS object-position) */
ALTER TABLE courses ADD COLUMN thumbnail_focus VARCHAR(16) NOT NULL DEFAULT '50% 50%';
