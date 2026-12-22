const Joi = require('joi');
const { authenticationToken, requireAdmin } = require('../middleware/auth');
const { CurriculumStore } = require('../models/curriculum');
const { cleanRichText, isEmptyRichText } = require('../utilis/richText');
const { clientIp } = require('../utilis/rateLimit');

/** Wrong access codes allowed per client IP per day (Pacific time) */
const MAX_FAILURES = 5;
const TODAY = "(NOW() AT TIME ZONE 'America/Los_Angeles')::date";
const LOCKED = "You've used today's tries. You can try again tomorrow.";

/** Tries left today for this IP */
const triesLeft = async (pool, ip) => {
	const r = await pool.query(`SELECT failures FROM curriculum_code_attempts WHERE ip = $1 AND day = ${TODAY}`, [ip]);
	return Math.max(0, MAX_FAILURES - (r.rows[0]?.failures ?? 0));
};

/**
 * Take one of today's tries before the code is checked (so guesses sent all
 * at once can't slip past the limit). Returns the count including this try.
 * Earlier days are cleared out.
 */
const takeTry = async (pool, ip) => {
	const r = await pool.query(
		`INSERT INTO curriculum_code_attempts (ip, day, failures) VALUES ($1, ${TODAY}, 1)
		 ON CONFLICT (ip, day) DO UPDATE SET failures = curriculum_code_attempts.failures + 1
		 RETURNING failures`,
		[ip]
	);
	pool.query(`DELETE FROM curriculum_code_attempts WHERE day < ${TODAY} - 1`).catch(() => {});
	return r.rows[0].failures;
};

/** A right code: give the try back */
const returnTry = (pool, ip) =>
	pool.query(
		`UPDATE curriculum_code_attempts SET failures = GREATEST(failures - 1, 0) WHERE ip = $1 AND day = ${TODAY}`,
		[ip]
	);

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

	app.get('/curriculum', async (req, res) => {
		try {
			return res.status(200).json(await store(req).publicStages());
		} catch (error) {
			console.error('Curriculum error:', error);
			return res.status(500).json({ error: 'Failed to load the curriculum' });
		}
	});

	// Tries left today, so the page can hide the code box once they're used
	app.get('/curriculum/attempts', async (req, res) => {
		try {
			const left = await triesLeft(req.app.locals.pool, clientIp(req));
			return res.status(200).json({ tries_left: left, locked: left === 0 });
		} catch (error) {
			console.error('Curriculum attempts error:', error);
			return res.status(500).json({ error: 'Could not check' });
		}
	});

	// 5 wrong codes per IP per day (both syllabi together); a right code costs nothing
	app.post('/curriculum/:key/unlock', async (req, res) => {
		const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
		if (!code || code.length > 200) return res.status(400).json({ error: 'Enter the access code' });
		try {
			const pool = req.app.locals.pool;
			const ip = clientIp(req);
			const used = await takeTry(pool, ip);
			if (used > MAX_FAILURES) {
				await returnTry(pool, ip); // keep the count at the limit
				return res.status(429).json({ error: LOCKED, tries_left: 0, locked: true });
			}
			const token = await store(req).unlock(req.params.key, code);
			if (token) await returnTry(pool, ip);
			if (!token) {
				const left = MAX_FAILURES - used;
				return res.status(left === 0 ? 429 : 403).json({
					error: left === 0 ? LOCKED : `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left today.`,
					tries_left: left,
					locked: left === 0,
				});
			}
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
