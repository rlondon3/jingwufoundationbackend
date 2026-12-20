const { authenticationToken, requireAdmin } = require('../middleware/auth');

/**
 * Reviews of Jing Wu Pai E-Learning itself, shown on /elearning: a row in
 * `reviews` with no course, one per member. A new or changed review waits
 * for the admin to publish it.
 */

/** "Raphael Smith" -> "Raphael S." */
const shortName = (name, username) => {
	const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
	if (!parts.length) return username || 'Member';
	const first = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
	return parts.length > 1 ? `${first} ${parts[parts.length - 1].charAt(0).toUpperCase()}.` : first;
};

const platform_reviews_route = (app) => {
	const pool = app.locals.pool;

	/** GET /platform-reviews -> { count, average, reviews: [{ id, name, location, rating, text, created_at }] } (published only) */
	app.get('/platform-reviews', async (req, res) => {
		try {
			const rows = (
				await pool.query(
					`SELECT r.id, r.rating, r.review_text, r.created_at, u.name, u.username, u.city, u.country
					 FROM reviews r JOIN users u ON u.id = r.user_id
					 WHERE r.course_id IS NULL AND r.is_published AND COALESCE(r.review_text, '') <> ''
					 ORDER BY r.created_at DESC LIMIT 100`
				)
			).rows;
			const count = rows.length;
			const average = count ? Math.round((rows.reduce((a, r) => a + r.rating, 0) / count) * 10) / 10 : null;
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

	/** GET /me/platform-review -> the member's own review, or null */
	app.get('/me/platform-review', authenticationToken, async (req, res) => {
		const r = (
			await pool.query(
				'SELECT id, rating, review_text AS text, is_published, created_at, updated_at FROM reviews WHERE user_id = $1 AND course_id IS NULL',
				[req.user.id]
			)
		).rows[0];
		return res.json({ review: r || null });
	});

	/** PUT /me/platform-review { rating 1-5, text }: write or change it; it waits for approval */
	app.put('/me/platform-review', authenticationToken, async (req, res) => {
		try {
			const rating = Number(req.body?.rating);
			const text = String(req.body?.text || '').trim();
			if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: 'Choose 1 to 5 stars' });
			if (text.length < 10) return res.status(400).json({ error: 'Write a few words about your experience' });
			if (text.length > 2000) return res.status(400).json({ error: 'Please keep it under 2,000 characters' });
			const r = (
				await pool.query(
					`INSERT INTO reviews (user_id, course_id, rating, review_text, is_verified, is_published)
					 VALUES ($1, NULL, $2, $3, true, false)
					 ON CONFLICT (user_id) WHERE course_id IS NULL
					 DO UPDATE SET rating = EXCLUDED.rating, review_text = EXCLUDED.review_text,
					   is_published = CASE WHEN reviews.rating = EXCLUDED.rating AND reviews.review_text = EXCLUDED.review_text
					                       THEN reviews.is_published ELSE false END,
					   updated_at = CURRENT_TIMESTAMP
					 RETURNING id, rating, review_text AS text, is_published, created_at, updated_at`,
					[req.user.id, rating, text]
				)
			).rows[0];
			return res.json({ review: r });
		} catch (err) {
			console.error('Platform review save failed:', err.message);
			return res.status(500).json({ error: 'Could not save your review' });
		}
	});

	/** DELETE /me/platform-review */
	app.delete('/me/platform-review', authenticationToken, async (req, res) => {
		await pool.query('DELETE FROM reviews WHERE user_id = $1 AND course_id IS NULL', [req.user.id]);
		return res.status(204).end();
	});

	/** GET /admin/platform-reviews: every one, waiting first */
	app.get('/admin/platform-reviews', authenticationToken, requireAdmin, async (req, res) => {
		const rows = (
			await pool.query(
				`SELECT r.id, r.user_id, r.rating, r.review_text AS text, r.is_published, r.created_at, r.updated_at,
				        u.name, u.username, u.email
				 FROM reviews r JOIN users u ON u.id = r.user_id
				 WHERE r.course_id IS NULL
				 ORDER BY r.is_published, COALESCE(r.updated_at, r.created_at) DESC`
			)
		).rows;
		return res.json({ reviews: rows });
	});

	/** PUT /admin/platform-reviews/:id { is_published } */
	app.put('/admin/platform-reviews/:id', authenticationToken, requireAdmin, async (req, res) => {
		const r = await pool.query(
			'UPDATE reviews SET is_published = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND course_id IS NULL RETURNING id, is_published',
			[req.body?.is_published === true, Number(req.params.id)]
		);
		if (!r.rowCount) return res.status(404).json({ error: 'Not found' });
		return res.json(r.rows[0]);
	});

	/** DELETE /admin/platform-reviews/:id */
	app.delete('/admin/platform-reviews/:id', authenticationToken, requireAdmin, async (req, res) => {
		await pool.query('DELETE FROM reviews WHERE id = $1 AND course_id IS NULL', [Number(req.params.id)]);
		return res.status(204).end();
	});
};

module.exports = { platform_reviews_route, shortName };
