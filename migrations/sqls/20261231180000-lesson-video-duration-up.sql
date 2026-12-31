/* How long a lesson's private video runs (seconds): its play links last about that long */
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS private_duration NUMERIC;
