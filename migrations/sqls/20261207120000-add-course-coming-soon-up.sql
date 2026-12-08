-- An unpublished course can be listed on the website and in the app as
-- "Coming soon" (not purchasable), with a newsletter pre-signup.
ALTER TABLE courses ADD COLUMN coming_soon BOOLEAN NOT NULL DEFAULT false;
