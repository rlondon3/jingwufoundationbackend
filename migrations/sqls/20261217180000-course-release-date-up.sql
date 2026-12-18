/* When a Coming soon course is expected out: shown as "Coming Jan 15, 2027" instead of "Coming soon" */
ALTER TABLE courses ADD COLUMN IF NOT EXISTS release_date DATE;
