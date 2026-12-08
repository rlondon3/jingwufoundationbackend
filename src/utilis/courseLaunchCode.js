/**
 * Launch codes: a discount code an admin sets on a course (usually a Coming
 * soon one), emailed to people who sign up for the newsletter from that
 * course's page. Stored in course_launch_codes, never on the course row, so
 * public course responses can't include it.
 */

/** Codes as typed into Stripe: letters, digits, - and _ */
const LAUNCH_CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Resend the same course's code to an inbox no more often than this */
const RESEND_AFTER_MINUTES = 10;

/** The course's launch code, or null */
const getLaunchCode = async (pool, courseId) => {
	const res = await pool.query('SELECT code FROM course_launch_codes WHERE course_id = $1', [
		courseId,
	]);
	return res.rows[0]?.code || null;
};

/** Whether the course has a launch code (safe to tell anyone) */
const hasLaunchCode = async (pool, courseId) => Boolean(await getLaunchCode(pool, courseId));

/** Set or clear (empty / null) a course's launch code */
const setLaunchCode = async (pool, courseId, code) => {
	const value = String(code || '').trim();
	if (!value) {
		await pool.query('DELETE FROM course_launch_codes WHERE course_id = $1', [courseId]);
		return null;
	}
	await pool.query(
		`INSERT INTO course_launch_codes (course_id, code) VALUES ($1, $2)
		 ON CONFLICT (course_id) DO UPDATE SET code = EXCLUDED.code, updated_at = CURRENT_TIMESTAMP`,
		[courseId, value]
	);
	return value;
};

/** The course id in a sign-up source like "course-6", or null */
const courseIdFromSource = (source) => {
	const m = /^course-(\d{1,9})$/.exec(String(source || ''));
	return m ? Number(m[1]) : null;
};

/**
 * For a sign-up from a course page: the course's title and launch code to
 * email, claiming the send for this inbox. Null when the source isn't a
 * course, the course has no code, it isn't published or Coming soon, or this
 * inbox was sent it in the last RESEND_AFTER_MINUTES (so a lost email can be
 * recovered by signing up again, but an inbox can't be flooded).
 */
const claimLaunchCode = async (pool, source, emailKey) => {
	const courseId = courseIdFromSource(source);
	if (!courseId) return null;
	const course = await pool.query(
		`SELECT c.id, c.title, k.code FROM courses c
		 JOIN course_launch_codes k ON k.course_id = c.id
		 WHERE c.id = $1 AND NOT c.is_series AND (c.is_published OR c.coming_soon)`,
		[courseId]
	);
	const row = course.rows[0];
	if (!row) return null;
	const claimed = await pool.query(
		`INSERT INTO course_launch_code_emails (course_id, email_key) VALUES ($1, $2)
		 ON CONFLICT (course_id, email_key) DO UPDATE SET sent_at = CURRENT_TIMESTAMP
		   WHERE course_launch_code_emails.sent_at < NOW() - make_interval(mins => $3)
		 RETURNING course_id`,
		[courseId, emailKey, RESEND_AFTER_MINUTES]
	);
	return claimed.rows.length ? { courseId, title: row.title, code: row.code } : null;
};

/** Undo a claim when the email couldn't be sent, so signing up again retries */
const releaseLaunchCode = async (pool, courseId, emailKey) => {
	await pool.query(
		'DELETE FROM course_launch_code_emails WHERE course_id = $1 AND email_key = $2',
		[courseId, emailKey]
	);
};

module.exports = {
	LAUNCH_CODE_PATTERN,
	getLaunchCode,
	hasLaunchCode,
	setLaunchCode,
	courseIdFromSource,
	claimLaunchCode,
	releaseLaunchCode,
};
