/* YouTube videos shown on /media, managed from the admin dashboard */
CREATE TABLE IF NOT EXISTS media_videos (
    id SERIAL PRIMARY KEY,
    youtube_id VARCHAR(11) NOT NULL UNIQUE,
    title VARCHAR(255) NOT NULL,
    description TEXT,
    category VARCHAR(32) NOT NULL
        CHECK (category IN ('talks', 'demonstrations', 'teaching-moments')),
    status VARCHAR(16) NOT NULL DEFAULT 'published'
        CHECK (status IN ('draft', 'published')),
    published_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS media_videos_listing_idx
    ON media_videos (status, category, published_at DESC);
