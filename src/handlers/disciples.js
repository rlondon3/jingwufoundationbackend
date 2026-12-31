const Joi = require('joi');
const { authenticationToken, requireAdmin, optionalAuth } = require('../middleware/auth');
const { DiscipleStore } = require('../models/disciples');
const { clientIp } = require('../utilis/rateLimit');
const { videoEmbed } = require('../utilis/videoEmbed');
const { cleanRichText, isEmptyRichText } = require('../utilis/richText');
const { MAX_FAILURES, LOCKED, takeTry, returnTry } = require('./curriculum');

const NOT_A_VIDEO =
	"That video address isn't one we can show. Paste a YouTube, Vimeo or Bilibili link or embed code, or a video from the Media library.";

const text = (max) => Joi.string().trim().max(max).allow('', null);
const webUrl = Joi.string().trim().max(2000).uri({ scheme: ['https', 'http'] });
const blank = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
/** Text-editor HTML, cleaned (older plain text kept as is); null when empty */
const rich = (v) => {
	if (typeof v !== 'string' || isEmptyRichText(v)) return null;
	return /<[a-z][\s\S]*>/i.test(v) ? cleanRichText(v) : v.trim();
};

const discipleSchema = Joi.object({
	name: Joi.string().trim().min(1).max(200).required(),
	chinese_name: text(100),
	pinyin: text(200),
	focus: text(200),
	photo_url: webUrl.allow('', null),
	bio: text(20000),
	video: text(4000),
	// rumen: a card on /lineage; jiming: a name under the cards
	rank: Joi.string().valid('rumen', 'jiming').default('rumen'),
});

const itemSchema = Joi.object({
	kind: Joi.string().valid('note', 'file', 'video', 'link').required(),
	title: Joi.string().trim().min(1).max(300).required(),
	body: text(20000),
	url: Joi.when('kind', {
		is: Joi.valid('file', 'link'),
		then: webUrl.required(),
		otherwise: Joi.when('kind', { is: 'video', then: Joi.string().trim().max(4000).required(), otherwise: text(4000) }),
	}),
	file_name: text(300),
});

const badRequest = (res, error) => {
	const d = error.details?.[0];
	const field = d?.path?.[0];
	const message =
		(field === 'url' || field === 'photo_url') && d.type !== 'any.required'
			? 'Enter a full web address, starting with https://'
			: d?.message || error.message;
	return res.status(400).json({ error: message });
};

/**
 * Disciples: the cards on /lineage (GET /disciples, public), and the
 * disciples' page (/disciples) opened with one shared code: things the
 * instructor shares with them and the focus tracks' syllabi. The admin
 * manages both from that page, and needs no code.
 */
const disciples_route = (app) => {
	const store = (req) => new DiscipleStore(req.app.locals.pool);

	app.get('/disciples', async (req, res) => {
		try {
			const rows = await store(req).list();
			// What the instructor typed in for the video stays with the admin
			return res.status(200).json(rows.map(({ video_input, ...d }) => d));
		} catch (error) {
			console.error('Disciples error:', error);
			return res.status(500).json({ error: 'Failed to load the disciples' });
		}
	});

	// Shares today's tries with the curriculum codes
	app.post('/disciples/unlock', async (req, res) => {
		const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
		if (!code || code.length > 200) return res.status(400).json({ error: 'Enter the access code' });
		try {
			const pool = req.app.locals.pool;
			const ip = clientIp(req);
			const used = await takeTry(pool, ip);
			if (used > MAX_FAILURES) {
				await returnTry(pool, ip);
				return res.status(429).json({ error: LOCKED, tries_left: 0, locked: true });
			}
			const token = await store(req).unlock(code);
			if (token) {
				await returnTry(pool, ip);
				return res.status(200).json({ token });
			}
			const left = MAX_FAILURES - used;
			return res.status(left === 0 ? 429 : 403).json({
				error: left === 0 ? LOCKED : `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left today.`,
				tries_left: left,
				locked: left === 0,
			});
		} catch (error) {
			console.error('Disciples unlock error:', error);
			return res.status(500).json({ error: 'Could not check the code' });
		}
	});

	// The page's contents: with a token for the current code, or as the admin
	app.post('/disciples/hub', optionalAuth, async (req, res) => {
		try {
			const s = store(req);
			const admin = Boolean(req.user?.is_admin);
			if (!admin && !(await s.tokenValid(req.body?.token))) {
				return res.status(403).json({ error: 'Access code needed' });
			}
			const [items, syllabi] = await Promise.all([s.items(), s.syllabi()]);
			if (!admin) return res.status(200).json({ items, syllabi, admin });
			// The admin manages the lineage cards here too
			const [disciples, code_set_at] = await Promise.all([s.list(), s.codeSetAt()]);
			return res.status(200).json({ items, syllabi, admin, disciples, code_set_at });
		} catch (error) {
			console.error('Disciples hub error:', error);
			return res.status(500).json({ error: 'Failed to load the page' });
		}
	});

	// ---- Admin ----

	const discipleFields = (value) => {
		const embed = blank(value.video) ? videoEmbed(value.video) : null;
		if (blank(value.video) && !embed) return { error: NOT_A_VIDEO };
		return {
			fields: {
				name: value.name,
				chinese_name: blank(value.chinese_name),
				pinyin: blank(value.pinyin),
				focus: blank(value.focus) || '',
				photo_url: blank(value.photo_url),
				bio: rich(value.bio),
				video_input: blank(value.video),
				video_src: embed?.src || null,
				rank: value.rank,
			},
		};
	};

	app.post('/admin/disciples', authenticationToken, requireAdmin, async (req, res) => {
		const { error, value } = discipleSchema.validate(req.body || {});
		if (error) return badRequest(res, error);
		const made = discipleFields(value);
		if (made.error) return res.status(400).json({ error: made.error });
		try {
			return res.status(201).json(await store(req).create(made.fields));
		} catch (err) {
			console.error('Create disciple error:', err);
			return res.status(500).json({ error: 'Failed to add the disciple' });
		}
	});

	app.put('/admin/disciples/order', authenticationToken, requireAdmin, async (req, res) => {
		const ids = req.body?.ids;
		if (!Array.isArray(ids) || !ids.every((id) => Number.isInteger(id))) {
			return res.status(400).json({ error: 'ids must be a list of disciple ids' });
		}
		try {
			if (!(await store(req).reorder(ids))) return res.status(400).json({ error: 'List every disciple once' });
			return res.status(200).json(await store(req).list());
		} catch (err) {
			console.error('Reorder disciples error:', err);
			return res.status(500).json({ error: 'Failed to save the order' });
		}
	});

	app.put('/admin/disciples/:id', authenticationToken, requireAdmin, async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
		const { error, value } = discipleSchema.validate(req.body || {});
		if (error) return badRequest(res, error);
		const made = discipleFields(value);
		if (made.error) return res.status(400).json({ error: made.error });
		try {
			const saved = await store(req).update(id, made.fields);
			return saved ? res.status(200).json(saved) : res.status(404).json({ error: 'Disciple not found' });
		} catch (err) {
			console.error('Update disciple error:', err);
			return res.status(500).json({ error: 'Failed to save the disciple' });
		}
	});

	app.delete('/admin/disciples/:id', authenticationToken, requireAdmin, async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
		try {
			return (await store(req).remove(id))
				? res.status(200).json({ deleted: true })
				: res.status(404).json({ error: 'Disciple not found' });
		} catch (err) {
			console.error('Delete disciple error:', err);
			return res.status(500).json({ error: 'Failed to delete the disciple' });
		}
	});

	const itemFields = (value) => {
		const fields = {
			kind: value.kind,
			title: value.title,
			body: rich(value.body),
			url: value.kind === 'note' ? null : blank(value.url),
			video_src: null,
			file_name: value.kind === 'file' ? blank(value.file_name) : null,
		};
		if (value.kind === 'video') {
			const embed = videoEmbed(value.url);
			if (!embed) return { error: NOT_A_VIDEO };
			fields.video_src = embed.src;
		}
		return { fields };
	};

	app.post('/admin/disciple-items', authenticationToken, requireAdmin, async (req, res) => {
		const { error, value } = itemSchema.validate(req.body || {});
		if (error) return badRequest(res, error);
		const made = itemFields(value);
		if (made.error) return res.status(400).json({ error: made.error });
		try {
			return res.status(201).json(await store(req).createItem(made.fields));
		} catch (err) {
			console.error('Create disciple item error:', err);
			return res.status(500).json({ error: 'Failed to share it' });
		}
	});

	app.put('/admin/disciple-items/:id', authenticationToken, requireAdmin, async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
		const { error, value } = itemSchema.validate(req.body || {});
		if (error) return badRequest(res, error);
		const made = itemFields(value);
		if (made.error) return res.status(400).json({ error: made.error });
		try {
			const saved = await store(req).updateItem(id, made.fields);
			return saved ? res.status(200).json(saved) : res.status(404).json({ error: 'Not found' });
		} catch (err) {
			console.error('Update disciple item error:', err);
			return res.status(500).json({ error: 'Failed to save it' });
		}
	});

	app.delete('/admin/disciple-items/:id', authenticationToken, requireAdmin, async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
		try {
			return (await store(req).removeItem(id))
				? res.status(200).json({ deleted: true })
				: res.status(404).json({ error: 'Not found' });
		} catch (err) {
			console.error('Delete disciple item error:', err);
			return res.status(500).json({ error: 'Failed to delete it' });
		}
	});

	app.put('/admin/disciples-code', authenticationToken, requireAdmin, async (req, res) => {
		const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
		if (code.length < 4 || code.length > 200) return res.status(400).json({ error: 'The code needs at least 4 characters' });
		try {
			return res.status(200).json(await store(req).setCode(code));
		} catch (err) {
			console.error('Set disciples code error:', err);
			return res.status(500).json({ error: 'Failed to set the code' });
		}
	});
};

module.exports = { disciples_route };
