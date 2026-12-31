const { authenticationToken, authenticateUserId, requireAdmin } = require('../middleware/auth');
const { TermsOfServiceStore } = require('../models/termsOfService');
const { auditInfo } = require('./termsOfService');
const { profileError, publicName, attributionLine, profileComplete } = require('../utilis/publicName');
const { CURRENT_TERMS_VERSION, TERMS_EFFECTIVE_DATE } = require('../utilis/termsVersion');
const { sendMail, isConfigured } = require('../utilis/mailer');
const { escapeHtml } = require('../utilis/newsletterTemplate');
const { layout, p, button, SIGN_OFF, SIGN_OFF_TEXT, SITE_URL } = require('../utilis/publicationFeedbackEmails');

/**
 * Feedback license (rolls out 2027-01-01). Members give first and last name,
 * art and years, and agree that feedback may be published with
 * "First L., Art, N years". Existing members complete this on their next
 * sign-in. Admins publish a message as a testimonial only when it was sent
 * after the member's consent and the member isn't flagged.
 */

const PROFILE_FIELDS = `id, is_admin, first_name, last_name, name, martial_art, experience,
	feedback_consent, feedback_consent_at, terms_version, name_flagged`;

const effectiveDateText = () =>
	new Date(`${TERMS_EFFECTIVE_DATE}T12:00:00Z`).toLocaleDateString('en-US', {
		year: 'numeric',
		month: 'long',
		day: 'numeric',
		timeZone: 'UTC',
	});

/** Why a message can't be published (null = it can) */
const publishBlock = (message, author) => {
	if (!author || author.is_admin) return 'Only members’ messages can be published.';
	if (author.name_flagged) return 'This member is flagged: their feedback is not published.';
	if (!author.feedback_consent || !author.feedback_consent_at) return 'This member has not agreed to publication yet.';
	if (new Date(message.sent_at || message.created_at) < new Date(author.feedback_consent_at)) {
		return 'Sent before this member agreed to publication.';
	}
	if (!attributionLine(author)) return 'This member’s name, art or years are missing.';
	return null;
};

const consentMark = (message, author) => {
	if (!author?.feedback_consent_at) return 'no_consent';
	return new Date(message.sent_at || message.created_at) < new Date(author.feedback_consent_at) ? 'before' : 'after';
};

/** Each part of the excerpt (split at … or ...) must be words from the message */
const squash = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
const excerptFits = (excerpt, text) => {
	const whole = squash(text);
	const parts = String(excerpt)
		.split(/…|\.\.\./)
		.map(squash)
		.filter(Boolean);
	return parts.length > 0 && parts.every((part) => whole.includes(part.replace(/^[“"]|[”"]$/g, '')));
};

const renderTermsUpdate = (firstName) => {
	const date = effectiveDateText();
	const url = `${SITE_URL()}/app`;
	const heading = 'Our Terms of Service are changing';
	const greeting = firstName ? `Dear ${escapeHtml(firstName)},` : 'Hello,';
	const body = `
      ${p(greeting)}
      ${p(`We have updated the Terms of Service for the Jing Wu Foundation e-learning platform. The new Terms take effect on <strong>${date}</strong>.`)}
      ${p('The update adds a Feedback section. Comments, messages, reviews and suggestions you send us about the platform, courses or publications may be published, including in our advertising and promotion, together with your first name, last initial, art and years of training.')}
      ${p('Feedback you sent before you agree to the new Terms is not covered.')}
      ${p('It also adds a Series Pass section and updates the payment terms: payments are processed through Stripe or PayPal, all payments are final, including subscription payments, and subscriptions renew automatically until you cancel.')}
      ${p('The next time you sign in, you will be asked to confirm your name, art and years of training and to agree to the new Terms.')}
      ${button(url, 'Sign in')}
      ${p(SIGN_OFF)}`;
	const text = [
		greeting.replace(/&#39;/g, "'"),
		'',
		`We have updated the Terms of Service for the Jing Wu Foundation e-learning platform. The new Terms take effect on ${date}.`,
		'',
		'The update adds a Feedback section. Comments, messages, reviews and suggestions you send us about the platform, courses or publications may be published, including in our advertising and promotion, together with your first name, last initial, art and years of training.',
		'',
		'Feedback you sent before you agree to the new Terms is not covered.',
		'',
		'It also adds a Series Pass section and updates the payment terms: payments are processed through Stripe or PayPal, all payments are final, including subscription payments, and subscriptions renew automatically until you cancel.',
		'',
		'The next time you sign in, you will be asked to confirm your name, art and years of training and to agree to the new Terms.',
		'',
		`Sign in: ${url}`,
		'',
		SIGN_OFF_TEXT,
	].join('\n');
	return {
		subject: `Updated Terms of Service, effective ${date}`,
		html: layout(heading, body, 'You are receiving this because you have an account on jingwupai.org.'),
		text,
	};
};

const feedback_license_route = (app) => {
	const pool = app.locals.pool;
	const termsStore = new TermsOfServiceStore(pool);
	const getUser = async (id) =>
		(await pool.query(`SELECT ${PROFILE_FIELDS} FROM users WHERE id = $1`, [id])).rows[0] || null;

	/** Whether this member still has to complete the profile and consent, with what is known */
	app.get('/user/:id/feedback-profile', authenticateUserId, async (req, res) => {
		try {
			const u = await getUser(parseInt(req.params.id, 10));
			if (!u) return res.status(404).json({ error: 'User not found' });
			const version = CURRENT_TERMS_VERSION();
			// Prefill: split the old single name when no first/last is stored
			const [guessFirst, ...rest] = String(u.name || '').trim().split(/\s+/);
			return res.status(200).json({
				required: !u.is_admin && !profileComplete(u, version),
				terms_version: version,
				effective_date: TERMS_EFFECTIVE_DATE,
				first_name: u.first_name ?? guessFirst ?? '',
				last_name: u.last_name ?? rest.join(' '),
				art: u.martial_art || '',
				years: u.experience ?? null,
				feedback_consent: u.feedback_consent,
				attribution: attributionLine(u),
			});
		} catch (error) {
			console.error('Feedback profile error:', error);
			return res.status(500).json({ error: 'Could not load your profile' });
		}
	});

	/** Complete it: the four fields, the consent and the current Terms */
	app.put('/user/:id/feedback-profile', authenticateUserId, async (req, res) => {
		const id = parseInt(req.params.id, 10);
		const first_name = typeof req.body?.first_name === 'string' ? req.body.first_name.trim() : '';
		const last_name = typeof req.body?.last_name === 'string' ? req.body.last_name.trim() : '';
		const art = typeof req.body?.art === 'string' ? req.body.art.trim() : '';
		const problem = profileError({ first_name, last_name, art, years: req.body?.years });
		if (problem) return res.status(400).json({ error: problem });
		if (req.body?.feedback_consent !== true) {
			return res.status(400).json({ error: 'Please agree that your feedback may be published, to continue.' });
		}
		if (req.body?.terms_accepted !== true) {
			return res.status(400).json({ error: 'Please agree to the Terms of Service, to continue.' });
		}
		try {
			const version = CURRENT_TERMS_VERSION();
			const { cleanIpAddress, userAgent } = auditInfo(req);
			await termsStore.acceptTerms(id, version, cleanIpAddress, userAgent);
			const updated = await pool.query(
				`UPDATE users SET first_name = $2, last_name = $3, name = $2 || ' ' || $3, martial_art = $4, experience = $5,
					feedback_consent = TRUE,
					feedback_consent_at = CASE WHEN feedback_consent AND feedback_consent_at IS NOT NULL THEN feedback_consent_at ELSE NOW() END,
					terms_version = $6, updated_at = NOW()
				 WHERE id = $1 RETURNING ${PROFILE_FIELDS}`,
				[id, first_name, last_name, art, Number(req.body.years), version]
			);
			const u = updated.rows[0];
			if (!u) return res.status(404).json({ error: 'User not found' });
			return res.status(200).json({ required: false, attribution: attributionLine(u), name: u.name });
		} catch (error) {
			console.error('Save feedback profile error:', error);
			return res.status(500).json({ error: 'Could not save. Please try again.' });
		}
	});

	/** Admin: a member's attribution line and flag */
	app.get('/admin/users/:id/attribution', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const u = await getUser(parseInt(req.params.id, 10));
			if (!u) return res.status(404).json({ error: 'User not found' });
			return res.status(200).json({
				first_name: u.first_name,
				last_name: u.last_name,
				public_name: publicName(u.first_name, u.last_name),
				attribution: attributionLine(u),
				feedback_consent: u.feedback_consent,
				feedback_consent_at: u.feedback_consent_at,
				terms_version: u.terms_version,
				name_flagged: u.name_flagged,
			});
		} catch (error) {
			console.error('Attribution error:', error);
			return res.status(500).json({ error: 'Could not load' });
		}
	});

	app.put('/admin/users/:id/name-flag', authenticationToken, requireAdmin, async (req, res) => {
		if (typeof req.body?.name_flagged !== 'boolean') return res.status(400).json({ error: 'Send name_flagged true or false' });
		try {
			const r = await pool.query('UPDATE users SET name_flagged = $2 WHERE id = $1 RETURNING id, name_flagged', [
				parseInt(req.params.id, 10),
				req.body.name_flagged,
			]);
			if (!r.rows[0]) return res.status(404).json({ error: 'User not found' });
			return res.status(200).json(r.rows[0]);
		} catch (error) {
			console.error('Name flag error:', error);
			return res.status(500).json({ error: 'Could not save' });
		}
	});

	/**
	 * Admin, in Messages: for each message in a conversation, whether it was sent
	 * before or after the member's consent, whether it can be published and why
	 * not, and its testimonials
	 */
	app.get('/admin/testimonials/messages', authenticationToken, requireAdmin, async (req, res) => {
		const conversationId = parseInt(req.query.conversation_id, 10);
		if (!conversationId) return res.status(400).json({ error: 'conversation_id is required' });
		try {
			const msgs = (
				await pool.query(
					`SELECT m.id, m.sender_id, m.text, m.sent_at, m.created_at FROM messages m WHERE m.conversation_id = $1`,
					[conversationId]
				)
			).rows;
			const senderIds = [...new Set(msgs.map((m) => m.sender_id))];
			const authors = new Map(
				(
					await pool.query(`SELECT ${PROFILE_FIELDS} FROM users WHERE id = ANY($1::int[])`, [senderIds])
				).rows.map((u) => [u.id, u])
			);
			const published = (
				await pool.query(
					`SELECT id, source_id, testimonial_text, course_id, is_approved, is_public FROM testimonials
					 WHERE source_type = 'message' AND source_id = ANY($1::int[])`,
					[msgs.map((m) => m.id)]
				)
			).rows;
			const out = msgs
				.filter((m) => !authors.get(m.sender_id)?.is_admin)
				.map((m) => {
					const author = authors.get(m.sender_id);
					const reason = publishBlock(m, author);
					return {
						message_id: m.id,
						consent: consentMark(m, author),
						can_publish: !reason,
						reason,
						attribution: author ? attributionLine(author) : null,
						testimonials: published
							.filter((t) => t.source_id === m.id)
							.map((t) => ({ ...t, live: t.is_approved && t.is_public })),
					};
				});
			return res.status(200).json(out);
		} catch (error) {
			console.error('Testimonial message status error:', error);
			return res.status(500).json({ error: 'Could not load' });
		}
	});

	/** Admin: publish an excerpt of a member's message as a testimonial */
	app.post('/admin/testimonials/from-message', authenticationToken, requireAdmin, async (req, res) => {
		const messageId = parseInt(req.body?.message_id, 10);
		const excerpt = typeof req.body?.excerpt === 'string' ? req.body.excerpt.trim() : '';
		const courseId = req.body?.course_id ? parseInt(req.body.course_id, 10) || null : null;
		if (!messageId) return res.status(400).json({ error: 'message_id is required' });
		if (excerpt.length < 10 || excerpt.length > 2000) {
			return res.status(400).json({ error: 'The excerpt must be 10 to 2000 characters.' });
		}
		try {
			const m = (await pool.query('SELECT id, sender_id, text, sent_at, created_at FROM messages WHERE id = $1', [messageId])).rows[0];
			if (!m) return res.status(404).json({ error: 'Message not found' });
			const author = await getUser(m.sender_id);
			const reason = publishBlock(m, author);
			if (reason) return res.status(409).json({ error: reason });
			if (!excerptFits(excerpt, m.text)) {
				return res.status(400).json({
					error: 'The excerpt must be the member’s own words: you can cut parts (mark a cut with …) but not change them.',
				});
			}
			const line = attributionLine(author);
			const name = publicName(author.first_name, author.last_name);
			const r = await pool.query(
				`INSERT INTO testimonials (student_name, instructor_context, testimonial_text, is_approved, is_public, approved_at, approved_by,
					user_id, source_type, source_id, course_id, submitted_at)
				 VALUES ($1, $2, $3, TRUE, TRUE, NOW(), $4, $5, 'message', $6, $7, $8)
				 RETURNING id, testimonial_text, course_id, is_approved, is_public`,
				[name, line.slice(name.length + 2), excerpt, req.user?.username || 'admin', author.id, m.id, courseId, m.sent_at || m.created_at]
			);
			return res.status(201).json({ ...r.rows[0], attribution: line });
		} catch (error) {
			console.error('Publish testimonial error:', error);
			return res.status(500).json({ error: 'Could not publish' });
		}
	});

	/** Admin: take a testimonial down, or put it back */
	app.put('/admin/testimonials/:id/public', authenticationToken, requireAdmin, async (req, res) => {
		if (typeof req.body?.is_public !== 'boolean') return res.status(400).json({ error: 'Send is_public true or false' });
		try {
			const r = await pool.query(
				'UPDATE testimonials SET is_public = $2, updated_at = NOW() WHERE id = $1 RETURNING id, is_public',
				[parseInt(req.params.id, 10), req.body.is_public]
			);
			if (!r.rows[0]) return res.status(404).json({ error: 'Testimonial not found' });
			return res.status(200).json(r.rows[0]);
		} catch (error) {
			console.error('Testimonial public error:', error);
			return res.status(500).json({ error: 'Could not save' });
		}
	});

	// ---- The one-time "updated Terms" email ----
	const recipients = (version) =>
		pool.query(
			`SELECT u.id, u.email, u.first_name FROM users u
			 LEFT JOIN terms_update_emails e ON e.user_id = u.id AND e.terms_version = $1
			 WHERE NOT u.is_admin AND COALESCE(u.is_active, TRUE) AND u.email IS NOT NULL AND e.sent_at IS NULL
			 ORDER BY u.id`,
			[version]
		);

	app.get('/admin/terms-update-email', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const version = CURRENT_TERMS_VERSION();
			const pending = (await recipients(version)).rows.length;
			const sent = (
				await pool.query('SELECT COUNT(*)::int AS n, MAX(sent_at) AS last FROM terms_update_emails WHERE terms_version = $1 AND sent_at IS NOT NULL', [version])
			).rows[0];
			const failed = (
				await pool.query('SELECT COUNT(*)::int AS n FROM terms_update_emails WHERE terms_version = $1 AND sent_at IS NULL AND error IS NOT NULL', [version])
			).rows[0].n;
			const preview = renderTermsUpdate('Rich');
			return res.status(200).json({
				terms_version: version,
				effective_date: TERMS_EFFECTIVE_DATE,
				pending,
				sent: sent.n,
				last_sent_at: sent.last,
				failed,
				email_configured: isConfigured(),
				preview: { subject: preview.subject, text: preview.text },
			});
		} catch (error) {
			console.error('Terms email status error:', error);
			return res.status(500).json({ error: 'Could not load' });
		}
	});

	/** Send to every member not yet sent this version (safe to repeat: no one gets it twice) */
	app.post('/admin/terms-update-email/send', authenticationToken, requireAdmin, async (req, res) => {
		if (req.body?.confirm !== true) return res.status(400).json({ error: 'Confirm the send' });
		if (!isConfigured()) return res.status(503).json({ error: 'Email is not configured on the server' });
		try {
			const version = CURRENT_TERMS_VERSION();
			const list = (await recipients(version)).rows;
			let sent = 0;
			let failed = 0;
			for (const u of list) {
				const mail = renderTermsUpdate(u.first_name);
				try {
					await sendMail({ to: u.email, ...mail });
					await pool.query(
						`INSERT INTO terms_update_emails (user_id, terms_version, sent_at, error) VALUES ($1, $2, NOW(), NULL)
						 ON CONFLICT (user_id, terms_version) DO UPDATE SET sent_at = NOW(), error = NULL`,
						[u.id, version]
					);
					sent += 1;
				} catch (err) {
					failed += 1;
					await pool.query(
						`INSERT INTO terms_update_emails (user_id, terms_version, error) VALUES ($1, $2, $3)
						 ON CONFLICT (user_id, terms_version) DO UPDATE SET error = EXCLUDED.error`,
						[u.id, version, String(err?.message || err).slice(0, 500)]
					);
				}
			}
			return res.status(200).json({ sent, failed });
		} catch (error) {
			console.error('Terms email send error:', error);
			return res.status(500).json({ error: 'Could not send' });
		}
	});
};

module.exports = { feedback_license_route, renderTermsUpdate, excerptFits, publishBlock };
