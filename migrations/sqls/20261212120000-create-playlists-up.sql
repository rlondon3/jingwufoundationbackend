/* Playlists (video series) on the student dashboard, unlocked by inviting a friend */

CREATE TABLE IF NOT EXISTS playlists (
    id SERIAL PRIMARY KEY,
    title VARCHAR(200) NOT NULL,
    description TEXT,
    /* The first free_count videos (by position) play for everyone signed in */
    free_count INTEGER NOT NULL DEFAULT 1 CHECK (free_count >= 0),
    status VARCHAR(16) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS playlist_videos (
    id SERIAL PRIMARY KEY,
    playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    description TEXT,
    source VARCHAR(16) NOT NULL CHECK (source IN ('youtube', 'cloudinary')),
    youtube_id VARCHAR(11),
    /* The Cloudinary address it came from (admin only) */
    video_url TEXT,
    /* The private ("authenticated") Cloudinary copy students play, through expiring links */
    private_id TEXT,
    private_format VARCHAR(10),
    position INTEGER NOT NULL DEFAULT 0,
    /* The one video shown large at the top of the student dashboard */
    is_featured BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT playlist_videos_source_fields_check
        CHECK ((source = 'youtube' AND youtube_id IS NOT NULL)
            OR (source = 'cloudinary' AND private_id IS NOT NULL AND private_format IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS playlist_videos_order_idx ON playlist_videos (playlist_id, position, id);
CREATE UNIQUE INDEX IF NOT EXISTS playlist_videos_one_featured ON playlist_videos ((TRUE)) WHERE is_featured;

/* Each student's invite link for a playlist */
CREATE TABLE IF NOT EXISTS playlist_invites (
    id SERIAL PRIMARY KEY,
    playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    inviter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code VARCHAR(32) NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (playlist_id, inviter_id)
);

/* A friend who signed up through an invite; accepted once they confirm their email */
CREATE TABLE IF NOT EXISTS playlist_invite_signups (
    id SERIAL PRIMARY KEY,
    invite_id INTEGER NOT NULL REFERENCES playlist_invites(id) ON DELETE CASCADE,
    invitee_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    accepted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

/* Who has a playlist unlocked */
CREATE TABLE IF NOT EXISTS playlist_unlocks (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    unlocked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, playlist_id)
);

/* Email confirmation (sent to friends who sign up through an invite) */
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS email_verification_tokens (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash CHAR(64) NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
