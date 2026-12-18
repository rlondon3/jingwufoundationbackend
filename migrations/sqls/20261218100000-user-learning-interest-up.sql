-- What a member would like to learn: asked at sign-up and once in a pop-up
-- after sign-in. Guides which content gets made next.
ALTER TABLE users
	ADD COLUMN IF NOT EXISTS learning_interest TEXT
		CHECK (learning_interest IN ('xingyiquan', 'taijiquan', 'neigong', 'not_sure')),
	ADD COLUMN IF NOT EXISTS learning_interest_at TIMESTAMPTZ;
