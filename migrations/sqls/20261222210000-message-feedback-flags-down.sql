ALTER TABLE messages
  DROP COLUMN IF EXISTS feedback_flag_responded_at,
  DROP COLUMN IF EXISTS feedback_flag_response,
  DROP COLUMN IF EXISTS feedback_flag_renews_on,
  DROP COLUMN IF EXISTS feedback_flag_plan,
  DROP COLUMN IF EXISTS feedback_flag_case,
  DROP COLUMN IF EXISTS feedback_flagged_by,
  DROP COLUMN IF EXISTS feedback_flagged_at;
