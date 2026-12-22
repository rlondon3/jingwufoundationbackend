-- Admin flags a member's message as a request for personal feedback; the member
-- sees an automated notice (no Pass / use monthly Q&A / Q&A already used).
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS feedback_flagged_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS feedback_flagged_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS feedback_flag_case TEXT CHECK (feedback_flag_case IN ('free_period', 'no_pass', 'offer_qa', 'quota_used')),
  ADD COLUMN IF NOT EXISTS feedback_flag_plan TEXT,
  ADD COLUMN IF NOT EXISTS feedback_flag_renews_on DATE,
  ADD COLUMN IF NOT EXISTS feedback_flag_response TEXT CHECK (feedback_flag_response IN ('used_qa', 'declined')),
  ADD COLUMN IF NOT EXISTS feedback_flag_responded_at TIMESTAMPTZ;
