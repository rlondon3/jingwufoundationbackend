-- California's automatic renewal law: the member's agreement to the renewal
-- terms, as shown to them, kept for at least three years
CREATE TABLE IF NOT EXISTS membership_renewal_consents (
	id SERIAL PRIMARY KEY,
	user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
	email TEXT,
	plan TEXT NOT NULL,
	price_cents INTEGER NOT NULL,
	provider TEXT NOT NULL,
	terms TEXT NOT NULL,
	ip TEXT,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS membership_renewal_consents_user ON membership_renewal_consents(user_id);

-- Emails sent about a paid Pass (the confirmation, renewal reminders), so none goes twice
CREATE TABLE IF NOT EXISTS membership_notices (
	subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
	kind TEXT NOT NULL,
	sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (subscription_id, kind)
);
