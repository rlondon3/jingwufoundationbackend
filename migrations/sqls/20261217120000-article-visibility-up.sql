/* Who can read a published article:
   public       the public website (listed, searchable, in the sitemap)
   signed_in    anyone signed in to the e-learning, at /app/articles/<slug>
   series_pass  Series Pass members (and admins) only, at /app/articles/<slug>
   Private articles never appear on the public website. */
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS visibility VARCHAR(20) NOT NULL DEFAULT 'public'
    CHECK (visibility IN ('public', 'signed_in', 'series_pass'));
