DROP TABLE IF EXISTS membership_course_switches;
DROP TABLE IF EXISTS membership_course_choices;
ALTER TABLE user_courses DROP COLUMN IF EXISTS membership_modules;
ALTER TABLE subscriptions DROP COLUMN IF EXISTS plan;
