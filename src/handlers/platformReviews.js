const { authenticationToken, requireAdmin } = require('../middleware/auth');

/**
 * Reviews of Jing Wu Pai E-Learning itself, shown on /elearning. Members
 * don't write them unasked: like the course feedback trigger, a member is
 * asked on their dashboard once they finish the number of lessons set here,
 * or when the admin asks them. Their answer is a row in `reviews` with no
 * course (stars + review, shown once published) plus private answers to any
 * extra questions.
 */

const SNOOZE_DAYS = 7;
const MAX_TEXT = 2000;

/** "Raphael Smith" -> "Raphael S." */
const shortName = (name, username) => {
	const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
	if (!parts.length) return username || 'Member';
	const first = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
	return parts.length > 1 ? `${first} ${parts[parts.length - 1].charAt(0).toUpperCase()}.` : first;
};

const platform_reviews_route = (app) => {
	const pool = app.locals.pool;
	const admin = [authenticationToken, requireAdmin];

	const questions = async () =>
		(
			await pool.query(
				`SELECT id, question_text, question_type, is_required FROM platform_review_questions
				 WHERE is_active ORDER BY display_order, id`
			)
		).rows;

	/**
	 * The member's open request, if it's time to show it. Opens one first when
	 * the lesson trigger is met (once per member: never again after they
	 * answer or say no).
	 */
	const openRequest = async (userId) => {
		const open = (
			await pool.query('SELECT * FROM platform_review_requests WHERE user_id = $1 AND completed_at IS NULL', [userId])
		).rows[0];
		if (open) return open;
		const { trigger_lessons: n } = (await pool.query('SELECT trigger_lessons FROM platform_review_settings WHERE id = 1')).rows[0] || {};
		if (!n) return null;
		const ever = await pool.query('SELECT 1 FROM platform_review_requests WHERE user_id = $1 LIMIT 1', [userId]);
		const reviewed = await pool.query('SELECT 1 FROM reviews WHERE user_id = $1 AND course_id IS NULL', [userId]);
		if (ever.rowCount || reviewed.rowCount) return null;
		const done = (
			await pool.query('SELECT COUNT(*)::int AS n FROM user_lesson_progress WHERE user_id = $1 AND completed', [userId])
		).rows[0].n;
		if (done < n) return null;
		return (
			await pool.query(
				`INSERT INTO platform_review_requests (user_id, source) VALUES ($1, 'trigger')
				 ON CONFLICT (user_id) WHERE completed_at IS NULL DO NOTHING RETURNING *`,
				[userId]
			)
		).rows[0];
	};

	// ---- Public ----

	/** GET /platform-reviews -> { count, average, reviews: [{ id, name, location, rating, text, created_at }] } (published only) */
	app.get('/platform-reviews', async (req, res) => {
		try {
			const rows = (
				await pool.query(
					`SELECT r.id, r.rating, r.review_text, COALESCE(r.received_on::timestamp, r.created_at) AS created_at,
					        COALESCE(u.name, r.author_name) AS name, u.username, u.city, u.country
					 FROM reviews r LEFT JOIN users u ON u.id = r.user_id
					 WHERE r.course_id IS NULL AND r.is_published AND COALESCE(r.review_text, '') <> ''
					   AND (r.received_via IS NULL OR r.share_consent)
					 ORDER BY COALESCE(r.received_on::timestamp, r.created_at) DESC LIMIT 100`
				)
			).rows;
			const count = rows.length;
			// Feedback received directly may have no stars: the average counts only rated ones
			const rated = rows.filter((r) => r.rating);
			const average = rated.length ? Math.round((rated.reduce((a, r) => a + r.rating, 0) / rated.length) * 10) / 10 : null;
			return res.json({
				count,
				average,
				reviews: rows.map((r) => ({
					id: r.id,
					name: shortName(r.name, r.username),
					location: [r.city, r.country].filter(Boolean).join(', ') || null,
					rating: r.rating,
					text: r.review_text,
					created_at: r.created_at,
				})),
			});
		} catch (err) {
			console.error('Platform reviews failed:', err.message);
			return res.status(500).json({ error: 'Could not load reviews' });
		}
	});

	// ---- The member (asked on their dashboard) ----

	/** GET /me/platform-review/prompt -> { request: { id, questions } } when they're being asked now, else { request: null } */
	app.get('/me/platform-review/prompt', authenticationToken, async (req, res) => {
		try {
			if (req.user.is_admin) return res.json({ request: null });
			const r = await openRequest(req.user.id);
			if (!r || (r.snoozed_until && new Date(r.snoozed_until) > new Date())) return res.json({ request: null });
			return res.json({ request: { id: r.id, questions: await questions() } });
		} catch (err) {
			console.error('Review prompt failed:', err.message);
			return res.json({ request: null });
		}
	});

	/** POST /me/platform-review { rating, text, answers: [{ question_id, response_text | response_boolean }] } (only when asked) */
	app.post('/me/platform-review', authenticationToken, async (req, res) => {
		const client = await pool.connect();
		try {
			const open = (
				await client.query('SELECT id FROM platform_review_requests WHERE user_id = $1 AND completed_at IS NULL', [req.user.id])
			).rows[0];
			if (!open) return res.status(403).json({ error: 'Reviews are by invitation. Thank you for your interest!' });
			const rating = Number(req.body?.rating);
			const text = String(req.body?.text || '').trim();
			if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: 'Choose 1 to 5 stars' });
			if (text.length < 10) return res.status(400).json({ error: 'Write a few words about your experience' });
			if (text.length > MAX_TEXT) return res.status(400).json({ error: 'Please keep it under 2,000 characters' });

			const given = Array.isArray(req.body?.answers) ? req.body.answers : [];
			const answers = [];
			for (const q of await questions()) {
				const a = given.find((x) => Number(x?.question_id) === q.id) || {};
				if (q.question_type === 'yes_no') {
					const v = typeof a.response_boolean === 'boolean' ? a.response_boolean : null;
					if (q.is_required && v === null) return res.status(400).json({ error: `Please answer: ${q.question_text}` });
					if (v !== null) answers.push({ question_id: q.id, response_boolean: v });
				} else {
					const t = String(a.response_text || '').trim();
					if (q.is_required && !t) return res.status(400).json({ error: `Please answer: ${q.question_text}` });
					if (t.length > MAX_TEXT) return res.status(400).json({ error: 'One of your answers is too long.' });
					if (t) answers.push({ question_id: q.id, response_text: t });
				}
			}

			await client.query('BEGIN');
			const review = (
				await client.query(
					`INSERT INTO reviews (user_id, course_id, rating, review_text, is_verified, is_published)
					 VALUES ($1, NULL, $2, $3, true, false)
					 ON CONFLICT (user_id) WHERE course_id IS NULL AND received_via IS NULL
					 DO UPDATE SET rating = EXCLUDED.rating, review_text = EXCLUDED.review_text, is_published = false,
					   updated_at = CURRENT_TIMESTAMP
					 RETURNING id`,
					[req.user.id, rating, text]
				)
			).rows[0];
			await client.query('DELETE FROM platform_review_answers WHERE review_id = $1', [review.id]);
			for (const a of answers)
				await client.query(
					'INSERT INTO platform_review_answers (review_id, question_id, response_text, response_boolean) VALUES ($1, $2, $3, $4)',
					[review.id, a.question_id, a.response_text ?? null, a.response_boolean ?? null]
				);
			await client.query('UPDATE platform_review_requests SET completed_at = NOW(), review_id = $2 WHERE id = $1', [open.id, review.id]);
			await client.query('COMMIT');
			return res.status(201).json({ ok: true });
		} catch (err) {
			await client.query('ROLLBACK').catch(() => {});
			console.error('Platform review save failed:', err.message);
			return res.status(500).json({ error: 'Could not save your review' });
		} finally {
			client.release();
		}
	});

	/** POST /me/platform-review/later: ask again in a week */
	app.post('/me/platform-review/later', authenticationToken, async (req, res) => {
		await pool.query(
			`UPDATE platform_review_requests SET snoozed_until = NOW() + ($2 || ' days')::interval WHERE user_id = $1 AND completed_at IS NULL`,
			[req.user.id, String(SNOOZE_DAYS)]
		);
		return res.status(204).end();
	});

	/** POST /me/platform-review/decline: no thanks (the request closes with no review) */
	app.post('/me/platform-review/decline', authenticationToken, async (req, res) => {
		await pool.query('UPDATE platform_review_requests SET completed_at = NOW() WHERE user_id = $1 AND completed_at IS NULL', [req.user.id]);
		return res.status(204).end();
	});

	// ---- Admin ----

	/** GET /admin/platform-reviews -> { reviews (with private answers), requests (open), questions, settings } */
	app.get('/admin/platform-reviews', ...admin, async (req, res) => {
		try {
			const reviews = (
				await pool.query(
					`SELECT r.id, r.user_id, r.rating, r.review_text AS text, r.is_published, r.created_at, r.updated_at,
					        COALESCE(u.name, r.author_name) AS name, u.username, u.email,
					        r.received_via, r.received_on, r.author_name, r.share_consent,
					        COALESCE((SELECT json_agg(json_build_object('question', q.question_text, 'text', a.response_text, 'yes', a.response_boolean) ORDER BY q.display_order, q.id)
					                  FROM platform_review_answers a JOIN platform_review_questions q ON q.id = a.question_id
					                  WHERE a.review_id = r.id), '[]') AS answers
					 FROM reviews r LEFT JOIN users u ON u.id = r.user_id
					 WHERE r.course_id IS NULL
					 ORDER BY r.is_published, COALESCE(r.updated_at, r.created_at) DESC`
				)
			).rows;
			const requests = (
				await pool.query(
					`SELECT q.id, q.user_id, q.source, q.requested_at, q.snoozed_until, u.name, u.username
					 FROM platform_review_requests q JOIN users u ON u.id = q.user_id
					 WHERE q.completed_at IS NULL ORDER BY q.requested_at DESC`
				)
			).rows;
			const declined = (
				await pool.query('SELECT COUNT(*)::int AS n FROM platform_review_requests WHERE completed_at IS NOT NULL AND review_id IS NULL')
			).rows[0].n;
			const settings = (await pool.query('SELECT trigger_lessons FROM platform_review_settings WHERE id = 1')).rows[0];
			return res.json({ reviews, requests, declined, questions: await questions(), settings });
		} catch (err) {
			console.error('Admin platform reviews failed:', err.message);
			return res.status(500).json({ error: 'Could not load reviews' });
		}
	});

	/** PUT /admin/platform-reviews/settings { trigger_lessons } (0 = only when you ask) */
	app.put('/admin/platform-reviews/settings', ...admin, async (req, res) => {
		const n = Number(req.body?.trigger_lessons);
		if (!Number.isInteger(n) || n < 0 || n > 1000) return res.status(400).json({ error: 'Lessons must be 0 or more' });
		const r = await pool.query(
			'UPDATE platform_review_settings SET trigger_lessons = $1, updated_at = NOW() WHERE id = 1 RETURNING trigger_lessons',
			[n]
		);
		return res.json(r.rows[0]);
	});

	/** POST /admin/platform-reviews/questions { question_text, question_type, is_required } */
	app.post('/admin/platform-reviews/questions', ...admin, async (req, res) => {
		const text = String(req.body?.question_text || '').trim();
		const type = req.body?.question_type === 'yes_no' ? 'yes_no' : 'text';
		if (text.length < 3 || text.length > 500) return res.status(400).json({ error: 'Write the question (3 to 500 characters)' });
		const r = await pool.query(
			`INSERT INTO platform_review_questions (question_text, question_type, is_required, display_order)
			 VALUES ($1, $2, $3, COALESCE((SELECT MAX(display_order) + 1 FROM platform_review_questions), 0))
			 RETURNING id, question_text, question_type, is_required`,
			[text, type, req.body?.is_required === true]
		);
		return res.status(201).json(r.rows[0]);
	});

	/** DELETE /admin/platform-reviews/questions/:id (answers already given are kept) */
	app.delete('/admin/platform-reviews/questions/:id', ...admin, async (req, res) => {
		await pool.query('UPDATE platform_review_questions SET is_active = false WHERE id = $1', [Number(req.params.id)]);
		return res.status(204).end();
	});

	/** POST /admin/platform-reviews/requests { user_ids: [] }: ask these members on their dashboard */
	app.post('/admin/platform-reviews/requests', ...admin, async (req, res) => {
		const ids = [...new Set((Array.isArray(req.body?.user_ids) ? req.body.user_ids : []).map(Number).filter(Number.isInteger))];
		if (!ids.length || ids.length > 200) return res.status(400).json({ error: 'Choose 1 to 200 members' });
		const r = await pool.query(
			`INSERT INTO platform_review_requests (user_id, source)
			 SELECT u.id, 'admin' FROM users u WHERE u.id = ANY($1) AND NOT COALESCE(u.is_admin, false)
			 ON CONFLICT (user_id) WHERE completed_at IS NULL DO NOTHING RETURNING user_id`,
			[ids]
		);
		// Asking again brings back a request they put off
		await pool.query(
			"UPDATE platform_review_requests SET snoozed_until = NULL WHERE user_id = ANY($1) AND completed_at IS NULL",
			[ids]
		);
		return res.status(201).json({ asked: r.rowCount });
	});

	/** DELETE /admin/platform-reviews/requests/:id: stop asking */
	app.delete('/admin/platform-reviews/requests/:id', ...admin, async (req, res) => {
		await pool.query('DELETE FROM platform_review_requests WHERE id = $1 AND completed_at IS NULL', [Number(req.params.id)]);
		return res.status(204).end();
	});

	/** PUT /admin/platform-reviews/:id { is_published } */
	app.put('/admin/platform-reviews/:id', ...admin, async (req, res) => {
		const id = Number(req.params.id);
		const current = (await pool.query('SELECT received_via, share_consent, is_published FROM reviews WHERE id = $1 AND course_id IS NULL', [id])).rows[0];
		if (!current) return res.status(404).json({ error: 'Not found' });
		const consent = typeof req.body?.share_consent === 'boolean' ? req.body.share_consent : current.share_consent;
		let published = typeof req.body?.is_published === 'boolean' ? req.body.is_published : current.is_published;
		// Feedback you received directly is only shown if they agreed to it being shared
		if (current.received_via && !consent) {
			if (req.body?.is_published === true) return res.status(409).json({ error: "Tick that they agreed to it being shared first." });
			published = false;
		}
		const r = await pool.query(
			`UPDATE reviews SET is_published = $1, share_consent = $2, updated_at = CURRENT_TIMESTAMP
			 WHERE id = $3 RETURNING id, is_published, share_consent`,
			[published, consent, id]
		);
		return res.json(r.rows[0]);
	});

	/**
	 * POST /admin/platform-reviews/received { text, author_name?, user_id?, rating?, received_via,
	 * received_on?, share_consent, publish }: feedback someone gave you directly
	 */
	const VIA = ['email', 'text', 'in_person', 'phone', 'social', 'other'];
	app.post('/admin/platform-reviews/received', ...admin, async (req, res) => {
		try {
			const b = req.body || {};
			const text = String(b.text || '').trim();
			const via = String(b.received_via || '');
			const rating = b.rating == null || b.rating === '' ? null : Number(b.rating);
			const userId = b.user_id ? Number(b.user_id) : null;
			let name = String(b.author_name || '').trim().slice(0, 80);
			const on = b.received_on ? String(b.received_on) : null;
			if (text.length < 3 || text.length > 5000) return res.status(400).json({ error: 'Write what they said (3 to 5,000 characters).' });
			if (!VIA.includes(via)) return res.status(400).json({ error: 'Choose where it came from.' });
			if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 5)) return res.status(400).json({ error: 'Stars are 1 to 5, or none.' });
			if (on && (!/^\d{4}-\d{2}-\d{2}$/.test(on) || Number.isNaN(Date.parse(on)) || new Date(on) > new Date())) {
				return res.status(400).json({ error: 'Choose the date you received it (not in the future).' });
			}
			if (userId) {
				const u = (await pool.query('SELECT id, name FROM users WHERE id = $1', [userId])).rows[0];
				if (!u) return res.status(400).json({ error: 'That member was not found.' });
				if (!name) name = u.name || '';
			}
			if (!name) return res.status(400).json({ error: 'Add their name, or choose the member.' });
			const consent = b.share_consent === true;
			if (b.publish === true && !consent) return res.status(400).json({ error: "Tick that they agreed to it being shared before publishing." });
			const r = await pool.query(
				`INSERT INTO reviews (user_id, course_id, rating, review_text, is_published, is_verified,
				   received_via, received_on, author_name, share_consent, added_by)
				 VALUES ($1, NULL, $2, $3, $4, false, $5, $6, $7, $8, $9) RETURNING id`,
				[userId, rating, text, b.publish === true && consent, via, on, name, consent, req.user.id]
			);
			return res.status(201).json(r.rows[0]);
		} catch (err) {
			console.error('Add received feedback failed:', err.message);
			return res.status(500).json({ error: 'Could not add it.' });
		}
	});

	/** DELETE /admin/platform-reviews/:id */
	app.delete('/admin/platform-reviews/:id', ...admin, async (req, res) => {
		await pool.query('DELETE FROM reviews WHERE id = $1 AND course_id IS NULL', [Number(req.params.id)]);
		return res.status(204).end();
	});
};

module.exports = { platform_reviews_route, shortName };
