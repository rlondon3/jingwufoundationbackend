const { ResourceStore } = require('../models/resource');
const { MembershipStore } = require('../models/membership');
const { authenticationToken, requireAdmin } = require('../middleware/auth');
const { splitEbook } = require('../utilis/ebookChapters');

/**
 * Reading ebooks online with the Series Pass (library model: while the Pass
 * lasts). Yearly reads the whole book, monthly the first `free_chapters`;
 * only that part leaves the server. Bought and free ebooks keep the Resources
 * window they always had.
 */
const ebook_reader_route = (app) => {
	const pool = app.locals.pool;
	const store = new ResourceStore(pool);

	/**
	 * GET /ebooks/:id/read -> { access: 'full' | 'preview', title, html, chapters, chapters_shown, watermark }
	 * 403 { access: 'none' } without a Pass.
	 */
	app.get('/ebooks/:id/read', authenticationToken, async (req, res) => {
		try {
			const id = Number(req.params.id);
			if (!Number.isInteger(id)) return res.status(404).json({ error: 'Not found' });
			const book = await store.show(id, req.user.id);
			if (!book || book.type !== 'manual' || (!book.is_published && !req.user.is_admin)) return res.status(404).json({ error: 'Not found' });

			let access;
			if (req.user.is_admin || !book.is_add_on || book.user_has_access) access = 'full';
			else {
				const plan = await new MembershipStore(pool).planWithAccess(req.user.id);
				access = plan === 'yearly' ? 'full' : plan === 'monthly' ? 'preview' : null;
			}
			if (!access) return res.status(403).json({ access: 'none', error: 'Read this ebook with the Series Pass, or buy it' });

			const keep = access === 'preview' ? Math.max(0, book.free_chapters ?? 2) : Infinity;
			const { titles, html } = splitEbook(book.content, keep);
			const who = (await pool.query('SELECT email FROM users WHERE id = $1', [req.user.id])).rows[0];
			await pool.query(
				`INSERT INTO member_activity (user_id, kind, ref_id, opened_at) VALUES ($1, 'ebook', $2, NOW())
				 ON CONFLICT (user_id, kind, ref_id) DO UPDATE SET opened_at = NOW()`,
				[req.user.id, id]
			);
			res.set('Cache-Control', 'private, no-store');
			return res.json({
				id,
				title: book.title,
				access,
				html,
				chapters: titles,
				chapters_shown: Math.min(keep, titles.length),
				price: book.price,
				watermark: who?.email || '',
			});
		} catch (err) {
			console.error('Ebook read failed:', err.message);
			return res.status(500).json({ error: 'Could not open the ebook' });
		}
	});

	/** POST /admin/ebooks/preview { content, free_chapters } -> { chapters, html } what monthly members will read */
	app.post('/admin/ebooks/preview', authenticationToken, requireAdmin, (req, res) => {
		const keep = Number.isInteger(req.body?.free_chapters) ? req.body.free_chapters : 2;
		const { titles, html } = splitEbook(req.body?.content || '', keep);
		return res.json({ chapters: titles, html, chapters_shown: Math.min(keep, titles.length) });
	});
};

module.exports = { ebook_reader_route };
