-- The Series Pass's monthly Q&A session (Written Guidance): one per member
-- per calendar month (Pacific). The unique key makes a second one impossible.
CREATE TABLE IF NOT EXISTS membership_qa_sessions (
	id SERIAL PRIMARY KEY,
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	month CHAR(7) NOT NULL, -- 'YYYY-MM', Pacific
	booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	UNIQUE (user_id, month)
);
