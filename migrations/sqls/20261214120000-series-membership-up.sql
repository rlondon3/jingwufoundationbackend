/* Series membership: one monthly subscription (subscriptions.subscription_type
   = 'series_membership') that enrolls the member in every published Series.
   Enrollments it grants are marked so they can be paused when the membership
   ends without touching Series bought outright. */
ALTER TABLE user_courses ADD COLUMN IF NOT EXISTS granted_by_membership BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_user_courses_membership ON user_courses(user_id) WHERE granted_by_membership;

/* Buying a Series the membership already gave you makes it yours for good:
   the order trigger turns the membership's enrollment into a bought one. */
CREATE OR REPLACE FUNCTION handle_order_completion()
RETURNS TRIGGER AS $func$
BEGIN
    IF OLD.order_status != 'completed' AND NEW.order_status = 'completed' THEN
        NEW.completed_at := CURRENT_TIMESTAMP;

        -- Only direct course purchases enroll, not resource purchases
        IF NEW.is_add_on = false AND NEW.resource_id IS NULL THEN
            IF NOT EXISTS (
                SELECT 1 FROM user_courses
                WHERE user_id = NEW.user_id AND course_id = NEW.course_id
            ) THEN
                UPDATE users
                SET current_courses = array_append(current_courses, NEW.course_id),
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = NEW.user_id
                AND NOT (NEW.course_id = ANY(current_courses));

                INSERT INTO user_courses (user_id, course_id, start_date, progress)
                VALUES (NEW.user_id, NEW.course_id, CURRENT_DATE, 0);
            ELSE
                UPDATE user_courses
                SET granted_by_membership = false, is_active = true, updated_at = CURRENT_TIMESTAMP
                WHERE user_id = NEW.user_id AND course_id = NEW.course_id AND granted_by_membership;
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$func$ LANGUAGE plpgsql;
