/* Content fixes from the December 2026 site audit. Each change is guarded by
   the current value, so a record already edited in the admin is left alone. */

/* Articles: byline to the founder */
UPDATE blog_posts SET author = 'Raphael Smith' WHERE author = 'Jing Wu Foundation';

/* Articles: drop title suffixes, and fix slugs that lost apostrophes and
   accents. Old slugs go to blog_slug_redirects so shared links answer 301. */
CREATE TEMP TABLE audit_post_fixes (id INTEGER, old_title TEXT, new_title TEXT, old_slug TEXT, new_slug TEXT);
INSERT INTO audit_post_fixes VALUES
 (1, 'What is Xingyiquan? Beginner''s Guide to Internal Martial Arts', NULL,
     'what-is-xingyiquan-beginner-s-guide-to-internal-martial-arts', 'what-is-xingyiquan-beginners-guide-to-internal-martial-arts'),
 (2, 'Martial Arts Classes in Shasta County: Tai Chi on the Lake | Jing Wu Foundation', 'Martial Arts Classes in Shasta County: Tai Chi on the Lake',
     'martial-arts-classes-in-shasta-county-tai-chi-on-the-lake-jing-wu-foundation', 'martial-arts-classes-in-shasta-county-tai-chi-on-the-lake'),
 (4, 'Chinese Internal Arts: A Unique Cultural Alternative to Redding''s Martial Arts Scene', NULL,
     'chinese-internal-arts-a-unique-cultural-alternative-to-redding-s-martial-arts-scene', 'chinese-internal-arts-a-unique-cultural-alternative-to-reddings-martial-arts-scene'),
 (6, 'The Difference Between Relaxation and Sōng (松) in Internal Martial Arts', NULL,
     'the-difference-between-relaxation-and-s-ng-in-internal-martial-arts', 'the-difference-between-relaxation-and-song-in-internal-martial-arts'),
 (7, 'The Nature of Gong Fu vs. Immediate Utility | Deep Understanding', 'The Nature of Gong Fu vs. Immediate Utility',
     'the-nature-of-gong-fu-vs-immediate-utility-deep-understanding', 'the-nature-of-gong-fu-vs-immediate-utility'),
 (10, 'Neigong vs Neigong: The Undiscussed Frontier | Deep Understanding', 'Neigong vs Neigong: The Undiscussed Frontier',
     'neigong-vs-neigong-the-undiscussed-frontier-deep-understanding', 'neigong-vs-neigong-the-undiscussed-frontier');

INSERT INTO blog_slug_redirects (old_slug, post_id)
SELECT f.old_slug, f.id FROM audit_post_fixes f
JOIN blog_posts bp ON bp.id = f.id AND bp.slug = f.old_slug
WHERE NOT EXISTS (SELECT 1 FROM blog_posts other WHERE other.slug = f.new_slug)
ON CONFLICT (old_slug) DO NOTHING;

UPDATE blog_posts bp SET
    slug = f.new_slug,
    title = CASE WHEN f.new_title IS NOT NULL AND bp.title = f.old_title THEN f.new_title ELSE bp.title END,
    updated_at = CURRENT_TIMESTAMP
FROM audit_post_fixes f
WHERE bp.id = f.id AND bp.slug = f.old_slug
  AND NOT EXISTS (SELECT 1 FROM blog_posts other WHERE other.slug = f.new_slug);

DROP TABLE audit_post_fixes;

/* Classes: the billing period is now a field ("$100 / month"), so the
   hand-typed footnote goes */
UPDATE classes SET description = regexp_replace(description, '\s*\*Monthly Fee\s*$', '')
WHERE description ~ '\*Monthly Fee\s*$';

/* Publications: label both volumes the same way */
UPDATE resources SET title = 'The Jīng Wǔ Internal Canon (Vol. 1)'
WHERE id = 35 AND title = 'The Jīng Wǔ Internal Canon';
UPDATE resources SET title = 'The Jīng Wǔ Internal Canon (Vol. 2): The Classic of Dissolving Force'
WHERE id = 36 AND title = 'The Jīng Wǔ Internal Canon(Vol 2): The Classic of Dissolving Force';
