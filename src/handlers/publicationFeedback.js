const crypto = require('crypto');
const Joi = require('joi');
const { PublicationFeedbackStore } = require('../models/publicationFeedback');
const { CouponStore } = require('../models/coupon');
const { createStripeCode, retireStripeCode } = require('../utilis/stripeCoupons');
const { sendMail, isConfigured } = require('../utilis/mailer');
const { rateLimit } = require('../utilis/rateLimit');
const { renderFeedbackRequest, renderFeedbackThanks } = require('../utilis/publicationFeedbackEmails');
const { emailSchema } = require('./shopPurchases');
const { authenticationToken, requireAdmin } = require('../middleware/auth');

/**
 * Reader feedback for publications (ebooks), on the course feedback pattern.
 * The admin writes a publication's questions and emails buyers a private
 * link; a reader who answers gets a one-time code (default 20% off, 90 days)
 * for any ebook or course. Featured answers show on the publication page.
 */

const DEFAULT_DISCOUNT = 20;
const CODE_DAYS = 90;
const MAX_ANSWER = 3000;

// Readable, unambiguous: no 0/O/1/I/L
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const readerCode = () => {
	const bytes = crypto.randomBytes(8);
	let s = '';
	for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
	return `READER-${s.slice(0, 4)}-${s.slice(4)}`;
};

const publicationTitle = async (pool, resourceId) => {
	const res = await pool.query('SELECT title FROM resources WHERE id = $1', [resourceId]);
	return res.rows[0]?.title || null;
};

/** Email (or re-email) an invitation; records success or the error */
const sendInvitation = async (pool, store, request, token) => {
	const title = await publicationTitle(pool, request.resource_id);
	const questions = await store.questions(request.resource_id);
	const { subject, html, text } = renderFeedbackRequest({
		title,
		questions,
		discountPercent: request.discount_percent,
		note: request.personal_note,
		token,
	});
	try {
		await sendMail({ to: request.email, subject, html, text });
		await store.markSent(request.id, null);
		return { ok: true };
	} catch (error) {
		console.error('Reader feedback email failed:', error.message);
		await store.markSent(request.id, String(error.message || 'Email failed').slice(0, 300));
		return { ok: false, error: error.message };
	}
};

/**
 * The thank-you code: a Stripe promotion code (one use, CODE_DAYS days),
 * recorded with the other coupons, then emailed. Returns the code or null.
 */
const issueCode = async (pool, store, request) => {
	if (request.coupon_code) return { code: request.coupon_code, expiresAt: request.coupon_expires_at };
	const expiresAt = new Date(Date.now() + CODE_DAYS * 24 * 60 * 60 * 1000);
	const code = readerCode();
	const made = await createStripeCode({
		code,
		percent_off: request.discount_percent,
		duration: 'once',
		max_redemptions: 1,
		redeem_by: expiresAt.toISOString(),
	});
	try {
		await new CouponStore(pool).create({
			stripe_coupon_id: made.coupon_id,
			code,
			percent_off: request.discount_percent,
			amount_off: null,
			duration: 'once',
			max_redemptions: 1,
			redeem_by: expiresAt,
		});
		await store.setCoupon(request.id, code, expiresAt);
	} catch (error) {
		await retireStripeCode({ code, stripe_coupon_id: made.coupon_id }).catch(() => {});
		throw error;
	}
	const title = await publicationTitle(pool, request.resource_id);
	const { subject, html, text } = renderFeedbackThanks({
		title,
		code,
		discountPercent: request.discount_percent,
		expiresAt,
	});
	await sendMail({ to: request.email, subject, html, text }).catch((error) =>
		console.error('Reader thank-you email failed:', error.message)
	);
	return { code, expiresAt };
};

/** A PayPal order was paid: switch off any reader code it used (Stripe can't count PayPal uses) */
const redeemReaderCodesForPayPalOrder = async (pool, paypalOrderId) => {
	const store = new PublicationFeedbackStore(pool);
	const codes = await store.redeemForPayPalOrder(paypalOrderId);
	for (const code of codes) {
		const row = await pool.query('SELECT stripe_coupon_id FROM coupons WHERE code = $1', [code]);
		await retireStripeCode({ code, stripe_coupon_id: row.rows[0]?.stripe_coupon_id }).catch((error) =>
			console.error('Retire reader code failed:', code, error.message)
		);
	}
};

const questionSchema = Joi.object({
	question_text: Joi.string().trim().min(3).max(500).required(),
	question_type: Joi.string().valid('text', 'yes_no').default('text'),
	is_required: Joi.boolean().default(false),
});

const sendSchema = Joi.object({
	emails: Joi.array().items(emailSchema.required()).min(1).max(50).required(),
	discount_percent: Joi.number().integer().min(1).max(100).default(DEFAULT_DISCOUNT),
	personal_note: Joi.string().allow('', null).max(4000),
});

const publication_feedback_route = (app) => {
	const pool = app.locals.pool;
	const store = new PublicationFeedbackStore(pool);
	const id = (v) => parseInt(v, 10);
	const fail = (res, label) => (error) => {
		console.error(`${label}:`, error);
		res.status(500).json({ error: `Failed to ${label.toLowerCase()}` });
	};

	// ---- Public ----

	// What the publication page shows (nothing at all until someone has answered)
	app.get('/resources/:id/featured-feedback', async (req, res) => {
		try {
			const featured = await store.featured(id(req.params.id));
			if (!featured) return res.status(404).json({ error: 'Publication not found' });
			return res.json(featured);
		} catch (error) {
			return fail(res, 'Load featured feedback')(error);
		}
	});

	const readerLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 30 });

	// The reader's form, from their private link
	app.get('/reader-feedback/:token', readerLimit, async (req, res) => {
		try {
			const request = await store.requestByToken(req.params.token);
			if (!request) return res.status(404).json({ error: 'This link is not valid. It may have been replaced by a newer email.' });
			const completed = Boolean(request.completed_at);
			return res.json({
				resource_id: request.resource_id,
				title: request.resource_title,
				discount_percent: request.discount_percent,
				completed,
				questions: completed
					? []
					: (await store.questions(request.resource_id)).map(({ id: qid, question_text, question_type, is_required }) => ({
							id: qid,
							question_text,
							question_type,
							is_required,
					  })),
				...(completed && request.coupon_code
					? { coupon_code: request.coupon_code, coupon_expires_at: request.coupon_expires_at }
					: {}),
			});
		} catch (error) {
			return fail(res, 'Load feedback form')(error);
		}
	});

	// The reader's answers: saved once, then their code
	app.post('/reader-feedback/:token', readerLimit, async (req, res) => {
		try {
			const request = await store.requestByToken(req.params.token);
			if (!request) return res.status(404).json({ error: 'This link is not valid.' });
			if (request.completed_at) return res.status(409).json({ error: 'You have already answered. Thank you!' });

			const name = String(req.body?.name || '').trim().slice(0, 100);
			const given = Array.isArray(req.body?.answers) ? req.body.answers : [];
			const questions = await store.questions(request.resource_id);
			const answers = [];
			for (const q of questions) {
				const a = given.find((x) => Number(x?.question_id) === q.id) || {};
				if (q.question_type === 'yes_no') {
					const value = typeof a.response_boolean === 'boolean' ? a.response_boolean : null;
					if (q.is_required && value === null) return res.status(400).json({ error: `Please answer: ${q.question_text}` });
					if (value !== null) answers.push({ question_id: q.id, response_boolean: value });
				} else {
					const text = String(a.response_text || '').trim();
					if (q.is_required && !text) return res.status(400).json({ error: `Please answer: ${q.question_text}` });
					if (text.length > MAX_ANSWER) return res.status(400).json({ error: 'One of your answers is too long.' });
					if (text) answers.push({ question_id: q.id, response_text: text });
				}
			}
			if (!answers.length) return res.status(400).json({ error: 'Please answer at least one question.' });

			const saved = await store.saveAnswers(request.id, name, answers);
			if (!saved) return res.status(409).json({ error: 'You have already answered. Thank you!' });

			// Their answers are safe; a code problem mustn't lose them
			try {
				const { code, expiresAt } = await issueCode(pool, store, request);
				return res.status(201).json({ coupon_code: code, coupon_expires_at: expiresAt, discount_percent: request.discount_percent });
			} catch (error) {
				console.error('Reader code failed:', error.message);
				return res.status(201).json({ coupon_code: null, discount_percent: request.discount_percent });
			}
		} catch (error) {
			return fail(res, 'Save answers')(error);
		}
	});

	// ---- Admin ----
	const admin = [authenticationToken, requireAdmin];

	app.get('/admin/resources/:id/feedback/questions', ...admin, async (req, res) => {
		try {
			return res.json(await store.questions(id(req.params.id)));
		} catch (error) {
			return fail(res, 'Load questions')(error);
		}
	});

	app.post('/admin/resources/:id/feedback/questions', ...admin, async (req, res) => {
		const { value, error } = questionSchema.validate(req.body || {});
		if (error) return res.status(400).json({ error: error.details[0].message });
		try {
			return res.status(201).json(await store.addQuestion(id(req.params.id), value));
		} catch (err) {
			return fail(res, 'Add question')(err);
		}
	});

	app.put('/admin/publication-feedback/questions/:id', ...admin, async (req, res) => {
		// No defaults here: a change to one field (e.g. the order) mustn't reset the others
		const schema = Joi.object({
			question_text: Joi.string().trim().min(3).max(500),
			question_type: Joi.string().valid('text', 'yes_no'),
			is_required: Joi.boolean(),
			display_order: Joi.number().integer().min(0),
		});
		const { value, error } = schema.validate(req.body || {});
		if (error) return res.status(400).json({ error: error.details[0].message });
		try {
			const updated = await store.updateQuestion(id(req.params.id), value);
			if (!updated) return res.status(404).json({ error: 'Question not found' });
			return res.json(updated);
		} catch (err) {
			return fail(res, 'Update question')(err);
		}
	});

	app.delete('/admin/publication-feedback/questions/:id', ...admin, async (req, res) => {
		try {
			await store.removeQuestion(id(req.params.id));
			return res.status(204).end();
		} catch (error) {
			return fail(res, 'Remove question')(error);
		}
	});

	app.get('/admin/resources/:id/feedback/requests', ...admin, async (req, res) => {
		try {
			return res.json(await store.requests(id(req.params.id)));
		} catch (error) {
			return fail(res, 'Load invitations')(error);
		}
	});

	// Email invitations to one or more readers
	app.post('/admin/resources/:id/feedback/requests', ...admin, async (req, res) => {
		const { value, error } = sendSchema.validate(req.body || {});
		if (error) return res.status(400).json({ error: error.details[0].message });
		const resourceId = id(req.params.id);
		try {
			if (!(await publicationTitle(pool, resourceId))) return res.status(404).json({ error: 'Publication not found' });
			if (!(await store.questions(resourceId)).length) {
				return res.status(400).json({ error: 'Add at least one question first.' });
			}
			if (!isConfigured()) return res.status(503).json({ error: 'Email is not set up on the server.' });
			const results = [];
			for (const email of [...new Set(value.emails)]) {
				const { request, token } = await store.createRequest(resourceId, {
					email,
					discount_percent: value.discount_percent,
					personal_note: value.personal_note,
				});
				const sent = await sendInvitation(pool, store, request, token);
				results.push({ email, ...sent });
			}
			return res.status(201).json({ results });
		} catch (err) {
			return fail(res, 'Send invitations')(err);
		}
	});

	// Re-send an unanswered invitation (a fresh link; the old one stops working)
	app.post('/admin/publication-feedback/requests/:id/resend', ...admin, async (req, res) => {
		try {
			const renewed = await store.renewToken(id(req.params.id));
			if (!renewed) return res.status(409).json({ error: 'Already answered, or not found.' });
			const sent = await sendInvitation(pool, store, renewed.request, renewed.token);
			return sent.ok ? res.json({ ok: true }) : res.status(502).json({ error: sent.error });
		} catch (error) {
			return fail(res, 'Resend invitation')(error);
		}
	});

	// Answered but the code didn't go out: issue and email it now
	app.post('/admin/publication-feedback/requests/:id/issue-code', ...admin, async (req, res) => {
		try {
			const request = await store.requestById(id(req.params.id));
			if (!request?.completed_at) return res.status(409).json({ error: 'Not answered yet.' });
			return res.json(await issueCode(pool, store, request));
		} catch (error) {
			return fail(res, 'Issue code')(error);
		}
	});

	app.delete('/admin/publication-feedback/requests/:id', ...admin, async (req, res) => {
		try {
			const request = await store.requestById(id(req.params.id));
			if (request?.completed_at) return res.status(409).json({ error: 'Answered invitations are kept with their answers.' });
			await store.deleteRequest(id(req.params.id));
			return res.status(204).end();
		} catch (error) {
			return fail(res, 'Delete invitation')(error);
		}
	});

	app.get('/admin/resources/:id/feedback/responses', ...admin, async (req, res) => {
		try {
			return res.json(await store.responses(id(req.params.id)));
		} catch (error) {
			return fail(res, 'Load answers')(error);
		}
	});

	app.put('/admin/publication-feedback/responses/:id/featured', ...admin, async (req, res) => {
		try {
			const updated = await store.setFeatured(id(req.params.id), req.body?.is_featured === true);
			if (!updated) return res.status(404).json({ error: 'Only written answers can be shown on the page.' });
			return res.json(updated);
		} catch (error) {
			return fail(res, 'Update answer')(error);
		}
	});

	app.put('/admin/resources/:id/feedback/featured-heading', ...admin, async (req, res) => {
		try {
			await store.setHeading(id(req.params.id), req.body?.heading);
			return res.json({ ok: true });
		} catch (error) {
			return fail(res, 'Save heading')(error);
		}
	});
};

module.exports = { publication_feedback_route, redeemReaderCodesForPayPalOrder, DEFAULT_DISCOUNT };
