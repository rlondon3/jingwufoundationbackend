/* Old article addresses. When a post's slug changes (title edit, slug fix),
   the old one is kept here and /articles/<old> answers 301 to the new one. */
CREATE TABLE blog_slug_redirects (
    old_slug VARCHAR(250) PRIMARY KEY,
    post_id INTEGER NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_blog_slug_redirects_post ON blog_slug_redirects(post_id);

/* New articles are bylined to the founder unless the editor says otherwise */
ALTER TABLE blog_posts ALTER COLUMN author SET DEFAULT 'Raphael Smith';
