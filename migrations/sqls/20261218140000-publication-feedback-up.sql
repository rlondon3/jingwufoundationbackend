-- Reader feedback for publications (ebooks). Mirrors the course feedback
-- system, but readers are guest buyers: the admin emails them a private
-- link (no account), and on finishing they get a one-time discount code.

-- The questions asked about one publication
CREATE TABLE IF NOT EXISTS publication_feedback_questions (
	id SERIAL PRIMARY KEY,
	resource_id INTEGER NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
	question_text TEXT NOT NULL,
	question_type VARCHAR(20) NOT NULL DEFAULT 'text' CHECK (question_type IN ('text', 'yes_no')),
	is_required BOOLEAN NOT NULL DEFAULT false,
	display_order INTEGER NOT NULL DEFAULT 0,
	is_active BOOLEAN NOT NULL DEFAULT true,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pub_feedback_questions_resource
	ON publication_feedback_questions(resource_id, is_active, display_order);

-- One emailed invitation to one reader. The link carries a random token;
-- only its hash is stored.
CREATE TABLE IF NOT EXISTS publication_feedback_requests (
	id SERIAL PRIMARY KEY,
	resource_id INTEGER NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
	email VARCHAR(255) NOT NULL,
	token_hash CHAR(64) NOT NULL UNIQUE,
	discount_percent INTEGER NOT NULL DEFAULT 20 CHECK (discount_percent BETWEEN 1 AND 100),
	personal_note TEXT,
	sent_at TIMESTAMPTZ,
	email_error TEXT,
	completed_at TIMESTAMPTZ,
	reviewer_name VARCHAR(100),
	-- The thank-you code (a Stripe promotion code, one use, 90 days)
	coupon_code VARCHAR(50) UNIQUE,
	coupon_expires_at TIMESTAMPTZ,
	-- PayPal doesn't count Stripe redemptions: a PayPal checkout that uses the
	-- code is noted here, and the code is switched off when it's paid
	coupon_paypal_order_id VARCHAR(64),
	coupon_redeemed_at TIMESTAMPTZ,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pub_feedback_requests_resource
	ON publication_feedback_requests(resource_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pub_feedback_requests_paypal
	ON publication_feedback_requests(coupon_paypal_order_id) WHERE coupon_paypal_order_id IS NOT NULL;

-- A reader's answers; the admin features the ones shown on the page
CREATE TABLE IF NOT EXISTS publication_feedback_responses (
	id SERIAL PRIMARY KEY,
	request_id INTEGER NOT NULL REFERENCES publication_feedback_requests(id) ON DELETE CASCADE,
	question_id INTEGER NOT NULL REFERENCES publication_feedback_questions(id) ON DELETE CASCADE,
	response_text TEXT,
	response_boolean BOOLEAN,
	is_featured BOOLEAN NOT NULL DEFAULT false,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	UNIQUE (request_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_pub_feedback_responses_featured
	ON publication_feedback_responses(question_id) WHERE is_featured;

ALTER TABLE resources ADD COLUMN IF NOT EXISTS featured_feedback_heading VARCHAR(150);
