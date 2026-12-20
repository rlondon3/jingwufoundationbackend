/* What a playlist offers after its free videos:
   invites on  - "invite a friend to unlock" (as before; existing playlists keep it)
   invites off - a preview of the Series: the rest opens with the Series Pass (new playlists) */
ALTER TABLE playlists ADD COLUMN IF NOT EXISTS invites_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE playlists ALTER COLUMN invites_enabled SET DEFAULT FALSE;
