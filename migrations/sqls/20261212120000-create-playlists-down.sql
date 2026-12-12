DROP TABLE IF EXISTS email_verification_tokens;
ALTER TABLE users DROP COLUMN IF EXISTS email_verified_at;
DROP TABLE IF EXISTS playlist_unlocks;
DROP TABLE IF EXISTS playlist_invite_signups;
DROP TABLE IF EXISTS playlist_invites;
DROP TABLE IF EXISTS playlist_videos;
DROP TABLE IF EXISTS playlists;
