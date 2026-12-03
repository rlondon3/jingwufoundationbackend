-- People who signed up for the newsletter on the website (homepage or
-- footer form) without an account or a purchase. Emails are stored
-- lowercase. Unsubscribing sets unsubscribed_at; signing up again clears it.
CREATE TABLE newsletter_subscribers (
  id SERIAL PRIMARY KEY,
  email VARCHAR(320) NOT NULL UNIQUE,
  source VARCHAR(32),
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  unsubscribed_at TIMESTAMP DEFAULT NULL,
  -- When a community member who signed up here was sent the (gift-free)
  -- welcome, so repeat sign-ups don't email them again
  welcomed_at TIMESTAMP DEFAULT NULL
);

-- One free-ebook gift code per new subscriber, emailed with the welcome
-- message. Community members (platform accounts) don't get one.
-- gift_key is the address with +tags (and Gmail dots) removed, so one inbox
-- gets one gift however the address is written. A code is single use:
-- resource_id/redeemed_at are set when it is claimed. The emailed_at /
-- email_error / buyer_email columns mirror stripe_orders and paypal_orders
-- so a claimed gift is listed and resent with the other shop purchases.
CREATE TABLE newsletter_gifts (
  id SERIAL PRIMARY KEY,
  code VARCHAR(32) NOT NULL UNIQUE,
  gift_key VARCHAR(320) NOT NULL UNIQUE,
  buyer_email VARCHAR(320) NOT NULL,
  code_sent_at TIMESTAMP DEFAULT NULL,
  resource_id INTEGER REFERENCES resources(id) ON DELETE SET NULL,
  redeemed_at TIMESTAMP DEFAULT NULL,
  emailed_at TIMESTAMP DEFAULT NULL,
  email_error TEXT DEFAULT NULL,
  -- HMAC of the signing-up IP (never the raw address), to cap gifts per IP
  ip_hash VARCHAR(64),
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_newsletter_gifts_ip_hash ON newsletter_gifts (ip_hash, created_at);

-- Admin switch and the number of free ebooks to give away in total
INSERT INTO system_settings (setting_key, setting_value, description) VALUES
  ('newsletter_gift_enabled', 'true', 'Give new newsletter subscribers a free-ebook gift code'),
  ('newsletter_gift_limit', '10', 'Stop the free-ebook gift after this many books have been claimed')
ON CONFLICT (setting_key) DO NOTHING;
