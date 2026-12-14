/**
 * Launch codes: a discount code an admin sets on a course (usually a Coming
 * soon one), emailed to people who sign up for the newsletter from that
 * course's page. Stored in course_launch_codes, never on the course row, so
 * public course responses can't include it.
 */

/**
 * Codes as typed into Stripe: letters, digits, - and _. Either a promotion
 * code (any case) or a Stripe coupon id (case-sensitive), as checkout
 * accepts both; the coupon list is matched on either.
 */
const LAUNCH_CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** True while the newsletter's free-ebook gift is switched on */
const GIFT_ENABLED_SQL = `COALESCE((SELECT setting_value = 'true' FROM system_settings
  WHERE setting_key = 'newsletter_gift_enabled'), FALSE)`;

/** Where a launch code can be emailed, and its column */
const CHANNELS = { newsletter: 'send_to_newsletter', platform: 'send_to_platform' };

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
	// A new code goes to newsletter sign-ups as before, unless the free-ebook
	// gift is on (new subscribers never get both)
	await pool.query(
		`INSERT INTO course_launch_codes (course_id, code, send_to_newsletter)
		 VALUES ($1, $2, NOT (${GIFT_ENABLED_SQL}))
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
const claimLaunchCode = async (pool, source, emailKey, channel = 'newsletter') => {
	const courseId = courseIdFromSource(source);
	const column = CHANNELS[channel];
	if (!courseId || !column) return null;
	const course = await pool.query(
		`SELECT c.id, c.title, k.code, cp.percent_off FROM courses c
		 JOIN course_launch_codes k ON k.course_id = c.id
		 LEFT JOIN LATERAL (
		   SELECT percent_off, amount_off, redeem_by FROM coupons
		   WHERE UPPER(code) = UPPER(k.code) OR stripe_coupon_id = k.code
		   ORDER BY (stripe_coupon_id = k.code) DESC, id DESC LIMIT 1
		 ) cp ON TRUE
		 WHERE c.id = $1 AND NOT c.is_series AND (c.is_published OR c.coming_soon)
		   AND k.${column}
		   -- don't email a code the coupon list says has expired
		   AND (cp.redeem_by IS NULL OR cp.redeem_by > NOW())`,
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
	if (!claimed.rows.length) return null;
	// "50% off" when the code is a percentage coupon in the coupon list.
	// Fixed amounts aren't named: the coupon form and checkout disagree on
	// whether they're dollars or cents.
	const discount = row.percent_off ? `${row.percent_off}% off` : null;
	return { courseId, title: row.title, code: row.code, discount };
};

/** Undo a claim when the email couldn't be sent, so signing up again retries */
const releaseLaunchCode = async (pool, courseId, emailKey) => {
	await pool.query(
		'DELETE FROM course_launch_code_emails WHERE course_id = $1 AND email_key = $2',
		[courseId, emailKey]
	);
};

/**
 * Admin: every course's launch code with where it's sent, how many inboxes
 * got it, and its discount when the same code is in the coupon list.
 */
const listLaunchCodes = async (pool) => {
	const res = await pool.query(
		`SELECT k.course_id, c.title, k.code, c.coming_soon, c.is_published,
		        k.send_to_newsletter, k.send_to_platform, k.updated_at,
		        (SELECT COUNT(*) FROM course_launch_code_emails e WHERE e.course_id = k.course_id)::int AS sent_count,
		        cp.percent_off, cp.amount_off, cp.redeem_by
		 FROM course_launch_codes k
		 JOIN courses c ON c.id = k.course_id
		 LEFT JOIN LATERAL (
		   SELECT percent_off, amount_off, redeem_by FROM coupons
		   WHERE UPPER(code) = UPPER(k.code) OR stripe_coupon_id = k.code
		   ORDER BY (stripe_coupon_id = k.code) DESC, id DESC LIMIT 1
		 ) cp ON TRUE
		 ORDER BY c.coming_soon DESC, k.updated_at DESC`
	);
	return res.rows;
};

/** Whether any launch code goes to newsletter sign-ups */
const anyNewsletterLaunchCode = async (pool) => {
	const res = await pool.query(
		'SELECT 1 FROM course_launch_codes WHERE send_to_newsletter LIMIT 1'
	);
	return res.rows.length > 0;
};

/**
 * Switch where a course's launch code is sent. Returns the updated row, null
 * if the course has no code, or { error } when the newsletter switch would
 * be on at the same time as the free-ebook gift.
 */
const setLaunchChannels = async (pool, courseId, { newsletter, platform }) => {
	if (newsletter === true) {
		const gift = await pool.query(`SELECT ${GIFT_ENABLED_SQL} AS on`);
		if (gift.rows[0].on) {
			return {
				error:
					'Turn off the free ebook for newsletter sign-ups first: new subscribers get either the ebook or a discount, never both.',
			};
		}
	}
	const res = await pool.query(
		`UPDATE course_launch_codes SET
		   send_to_newsletter = COALESCE($2, send_to_newsletter),
		   send_to_platform = COALESCE($3, send_to_platform),
		   updated_at = CURRENT_TIMESTAMP
		 WHERE course_id = $1 RETURNING course_id`,
		[courseId, newsletter ?? null, platform ?? null]
	);
	return res.rows[0] || null;
};

module.exports = {
	listLaunchCodes,
	anyNewsletterLaunchCode,
	setLaunchChannels,
	LAUNCH_CODE_PATTERN,
	getLaunchCode,
	hasLaunchCode,
	setLaunchCode,
	courseIdFromSource,
	claimLaunchCode,
	releaseLaunchCode,
};
