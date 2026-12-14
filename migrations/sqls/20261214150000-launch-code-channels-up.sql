/* Where each course's launch code is emailed: newsletter sign-ups (as
   before, so existing codes keep working) and/or new platform accounts.
   The newsletter one is never on while the free-ebook gift is on; the API
   enforces that. */
ALTER TABLE course_launch_codes
  ADD COLUMN send_to_newsletter BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN send_to_platform BOOLEAN NOT NULL DEFAULT FALSE;

/* New subscribers never get both: where the free-ebook gift is already on,
   existing codes stop going to newsletter sign-ups (the gift keeps running) */
UPDATE course_launch_codes SET send_to_newsletter = FALSE
WHERE COALESCE((SELECT setting_value = 'true' FROM system_settings
                WHERE setting_key = 'newsletter_gift_enabled'), FALSE);
