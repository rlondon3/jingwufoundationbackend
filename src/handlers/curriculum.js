const Joi = require('joi');
const { authenticationToken, requireAdmin } = require('../middleware/auth');
const { CurriculumStore } = require('../models/curriculum');
const { cleanRichText, isEmptyRichText } = require('../utilis/richText');
const { rateLimit } = require('../utilis/rateLimit');

/** Rich text from the editor: cleaned; empty becomes null */
const rich = (raw) => {
	if (raw === null) return null;
	const html = cleanRichText(String(raw));
	return isEmptyRichText(html) ? null : html;
};

/**
 * The curriculum page: GET /curriculum (public), protected syllabi opened
 * with a code (POST /curriculum/:key/unlock, then POST /curriculum/:key/syllabus
 * with { token }), and the admin editor.
 */
const curriculum_route = (app) => {
	const store = (req) => new CurriculumStore(req.app.locals.pool);
	const unlockLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 20 });

	app.get('/curriculum', async (req, res) => {
		try {
			return res.status(200).json(await store(req).publicStages());
		} catch (error) {
			console.error('Curriculum error:', error);
			return res.status(500).json({ error: 'Failed to load the curriculum' });
		}
	});

	app.post('/curriculum/:key/unlock', unlockLimit, async (req, res) => {
		const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
		if (!code || code.length > 200) return res.status(400).json({ error: 'Enter the access code' });
		try {
			const token = await store(req).unlock(req.params.key, code);
			if (!token) return res.status(403).json({ error: 'That code is not right' });
			return res.status(200).json({ token });
		} catch (error) {
			console.error('Curriculum unlock error:', error);
			return res.status(500).json({ error: 'Could not check the code' });
		}
	});

	app.post('/curriculum/:key/syllabus', async (req, res) => {
		try {
			const s = await store(req).protectedSyllabus(req.params.key, req.body?.token);
			if (!s) return res.status(403).json({ error: 'Access code needed' });
			return res.status(200).json(s);
		} catch (error) {
			console.error('Curriculum syllabus error:', error);
			return res.status(500).json({ error: 'Failed to load the syllabus' });
		}
	});

	app.get('/admin/curriculum', authenticationToken, requireAdmin, async (req, res) => {
		try {
			return res.status(200).json(await store(req).adminStages());
		} catch (error) {
			console.error('Admin curriculum error:', error);
			return res.status(500).json({ error: 'Failed to load the curriculum' });
		}
	});

	const schema = Joi.object({
		title: Joi.string().trim().min(1).max(120),
		subtitle: Joi.string().trim().max(200).allow('', null),
		description: Joi.string().max(100000).allow('', null),
		link_url: Joi.string()
			.trim()
			.max(500)
			.pattern(/^(\/|https?:\/\/)/)
			.allow('', null)
			.messages({ 'string.pattern.base': 'The link must start with / (a page on the site) or https://' }),
		link_label: Joi.string().trim().max(80).allow('', null),
		protected_syllabus: Joi.string().max(500000).allow('', null),
	});

	app.put('/admin/curriculum/:key', authenticationToken, requireAdmin, async (req, res) => {
		const { error, value } = schema.validate(req.body || {});
		if (error) return res.status(400).json({ error: error.details[0].message });
		const empty = (v) => (v === '' ? null : v);
		const fields = {
			title: value.title,
			subtitle: value.subtitle === undefined ? undefined : empty(value.subtitle),
			link_url: value.link_url === undefined ? undefined : empty(value.link_url),
			link_label: value.link_label === undefined ? undefined : empty(value.link_label),
			description: value.description === undefined ? undefined : rich(value.description),
			protected_syllabus: value.protected_syllabus === undefined ? undefined : rich(value.protected_syllabus),
		};
		try {
			const s = store(req);
			const current = await s.get(req.params.key);
			if (!current) return res.status(404).json({ error: 'Stage not found' });
			if (fields.protected_syllabus !== undefined && !current.is_protected) {
				return res.status(400).json({ error: 'Only the focus tracks have a protected syllabus' });
			}
			await s.update(req.params.key, fields);
			const all = await s.adminStages();
			return res.status(200).json(all.find((x) => x.stage_key === req.params.key));
		} catch (err) {
			console.error('Save curriculum stage error:', err);
			return res.status(500).json({ error: 'Failed to save' });
		}
	});

	app.put('/admin/curriculum/:key/code', authenticationToken, requireAdmin, async (req, res) => {
		const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
		if (code.length < 4 || code.length > 200) {
			return res.status(400).json({ error: 'The code needs at least 4 characters' });
		}
		try {
			const saved = await store(req).setCode(req.params.key, code);
			if (!saved) return res.status(404).json({ error: 'Not a protected stage' });
			return res.status(200).json(saved);
		} catch (error) {
			console.error('Set curriculum code error:', error);
			return res.status(500).json({ error: 'Failed to set the code' });
		}
	});
};

module.exports = { curriculum_route };
