-- How many chapters of an ebook the Monthly Series Pass may read
ALTER TABLE resources ADD COLUMN IF NOT EXISTS free_chapters INTEGER NOT NULL DEFAULT 2 CHECK (free_chapters >= 0);
