-- Where a message came from. NULL = typed by a person in Messages.
--   welcome   the automatic welcome to new members
--   automated other automatic notices (enrollment, video review ready, ...)
--   support   a request from the Support page
--   qa        a Series Pass monthly Q&A question
--   feedback  a practice question sent during the free period
ALTER TABLE messages ADD COLUMN IF NOT EXISTS source TEXT
  CHECK (source IN ('welcome', 'automated', 'support', 'qa', 'feedback'));

-- Existing welcome messages and Q&A questions, by their fixed wording
UPDATE messages m SET source = 'qa'
  WHERE source IS NULL AND text LIKE 'Series Pass Q&A (%';
UPDATE messages m SET source = 'support'
  WHERE source IS NULL AND text LIKE '**Support Request**%';
-- Welcome: the admin's first message in a conversation, starting "Welcome"
UPDATE messages m SET source = 'welcome'
  WHERE source IS NULL AND text ILIKE 'Welcome%'
    AND sender_id IN (SELECT id FROM users WHERE is_admin)
    AND m.id = (SELECT MIN(id) FROM messages f WHERE f.conversation_id = m.conversation_id);
UPDATE messages m SET source = 'automated'
  WHERE source IS NULL AND sender_id IN (SELECT id FROM users WHERE is_admin)
    AND (text LIKE 'Great news! An administrator has enrolled you%'
      OR text LIKE 'Your video review is ready.%'
      OR text LIKE 'Dear Student,%Thank you for your written guidance%'
      OR text LIKE 'Thank you for your written guidance questions.%');

-- A member who loses direct messaging to the instructor (two feedback flags in
-- 30 days, or set by the admin). Support and feedback stay open.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS messaging_restricted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS messaging_restricted_reason TEXT;
