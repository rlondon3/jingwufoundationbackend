DELETE FROM system_settings WHERE setting_key IN ('newsletter_gift_enabled', 'newsletter_gift_limit');
DROP TABLE IF EXISTS newsletter_gifts;
DROP TABLE IF EXISTS newsletter_subscribers;
