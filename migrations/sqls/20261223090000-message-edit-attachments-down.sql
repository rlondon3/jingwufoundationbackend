DROP INDEX IF EXISTS idx_messages_conversation_id_id;
ALTER TABLE messages
  DROP COLUMN IF EXISTS attachment_bytes,
  DROP COLUMN IF EXISTS attachment_name,
  DROP COLUMN IF EXISTS attachment_format,
  DROP COLUMN IF EXISTS attachment_kind,
  DROP COLUMN IF EXISTS attachment_id,
  DROP COLUMN IF EXISTS edited_at;
