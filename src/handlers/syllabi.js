const Joi = require('joi');
const { authenticationToken, requireAdmin } = require('../middleware/auth');
const { SyllabusStore, SyllabusError } = require('../models/syllabus');
const { cleanRichText, isEmptyRichText } = require('../utilis/richText');

const schema = Joi.object({
	title: Joi.string().trim().min(1).max(160),
	content: Joi.string().max(500000).allow('', null),
	class_ids: Joi.array().items(Joi.number().integer().positive()).max(200).unique(),
	stage_keys: Joi.array().items(Joi.string().max(60)).max(20).unique(),
});

/** Rich text from the editor: cleaned; empty becomes null */
const rich = (raw) => {
	if (raw === undefined) return undefined;
	if (raw === null) return null;
	const html = cleanRichText(String(raw));
	return isEmptyRichText(html) ? null : html;
};

/**
 * Admin > Syllabus: list, create, edit and delete syllabi, and link each to
 * classes and curriculum stages. The public pages that show them are the
 * class syllabus page (/classes/:id/syllabus) and the curriculum stage page.
 */
const syllabi_route = (app) => {
	const store = (req) => new SyllabusStore(req.app.locals.pool);
	const admin = [authenticationToken, requireAdmin];
	const fail = (res, err, what) => {
		if (err instanceof SyllabusError) return res.status(400).json({ error: err.message });
		console.error(`${what} error:`, err);
		return res.status(500).json({ error: `Failed to ${what.toLowerCase()}` });
	};

	app.get('/admin/syllabi', ...admin, async (req, res) => {
		try {
			const s = store(req);
			const [syllabi, targets] = await Promise.all([s.list(), s.targets()]);
			return res.status(200).json({ syllabi, ...targets });
		} catch (err) {
			return fail(res, err, 'Load syllabi');
		}
	});

	app.get('/admin/syllabi/:id', ...admin, async (req, res) => {
		try {
			const s = await store(req).get(parseInt(req.params.id) || 0);
			return s ? res.status(200).json(s) : res.status(404).json({ error: 'Syllabus not found' });
		} catch (err) {
			return fail(res, err, 'Load the syllabus');
		}
	});

	app.post('/admin/syllabi', ...admin, async (req, res) => {
		const { error, value } = schema.validate(req.body || {});
		if (error) return res.status(400).json({ error: error.details[0].message });
		if (!value.title) return res.status(400).json({ error: 'Give the syllabus a title' });
		try {
			return res.status(201).json(await store(req).create({ ...value, content: rich(value.content) ?? null }));
		} catch (err) {
			return fail(res, err, 'Create the syllabus');
		}
	});

	app.put('/admin/syllabi/:id', ...admin, async (req, res) => {
		const { error, value } = schema.validate(req.body || {});
		if (error) return res.status(400).json({ error: error.details[0].message });
		try {
			const s = await store(req).update(parseInt(req.params.id) || 0, { ...value, content: rich(value.content) });
			return s ? res.status(200).json(s) : res.status(404).json({ error: 'Syllabus not found' });
		} catch (err) {
			return fail(res, err, 'Save the syllabus');
		}
	});

	app.delete('/admin/syllabi/:id', ...admin, async (req, res) => {
		try {
			const ok = await store(req).remove(parseInt(req.params.id) || 0);
			return ok ? res.status(200).json({ deleted: true }) : res.status(404).json({ error: 'Syllabus not found' });
		} catch (err) {
			return fail(res, err, 'Delete the syllabus');
		}
	});
};

module.exports = { syllabi_route };
