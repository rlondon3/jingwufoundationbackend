-- Messages: edited time, and one private photo or file per message
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS attachment_id TEXT,
  ADD COLUMN IF NOT EXISTS attachment_kind TEXT CHECK (attachment_kind IN ('image', 'file')),
  ADD COLUMN IF NOT EXISTS attachment_format TEXT,
  ADD COLUMN IF NOT EXISTS attachment_name TEXT,
  ADD COLUMN IF NOT EXISTS attachment_bytes INTEGER;
-- Messages since the last one a reader has (live updates)
CREATE INDEX IF NOT EXISTS idx_messages_conversation_id_id ON messages(conversation_id, id);
