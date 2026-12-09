/* What a class price pays for: a month, one session, or the whole class once */
ALTER TABLE classes ADD COLUMN billing_period VARCHAR(16) NOT NULL DEFAULT 'month'
    CHECK (billing_period IN ('month', 'session', 'once'));
