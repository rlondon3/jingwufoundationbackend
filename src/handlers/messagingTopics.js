const { authenticationToken, requireAdmin } = require('../middleware/auth');
const { MessageStore } = require('../models/message');
const { qaStatus } = require('./membershipQa');
const { instructorId, isAdmin, directStatus, RESTRICTED_SQL, RESTRICT_DAYS } = require('../utilis/instructorMessaging');
const { notifyNewMessage } = require('../utilis/messageEmails');

/**
 * The ways members reach the instructor (see utilis/instructorMessaging.js):
 *
 * GET  /messages/instructor        what this member can do right now
 * POST /support                    a Support page request (always open; site, account, billing)
 * POST /messages/feedback-question a practice question during the free period
 * GET/PUT/DELETE /admin/users/:id/messaging   the admin's switch
 */
const CATEGORIES = {
	bug: 'Bug Report',
	feature: 'Feature Request',
	technical: 'Technical Issue',
	content: 'Content Issue',
	account: 'Account Issue',
	billing: 'Billing & Series Pass',
};
const PRIORITIES = { low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' };
const FEEDBACK_PER_DAY = 3;
const SUPPORT_PER_HOUR = 5;

const clip = (v, n) => String(v || '').trim().slice(0, n);

const deliver = async (pool, memberId, text, source) => {
	const admin = await instructorId(pool);
	if (!admin) throw new Error('No instructor account');
	const message = await new MessageStore(pool).sendMessage(memberId, admin, text, null, null, source);
	notifyNewMessage(pool, message, admin).catch((err) => console.error('New message email failed:', err.message));
	return message;
};

const recentCount = (pool, userId, source, interval) =>
	pool
		.query(`SELECT COUNT(*) FROM messages WHERE sender_id = $1 AND source = $2 AND sent_at > NOW() - $3::interval`, [
			userId,
			source,
			interval,
		])
		.then((r) => Number(r.rows[0].count));

const messaging_topics_route = (app) => {
	const pool = app.locals.pool;

	app.get('/messages/instructor', authenticationToken, async (req, res) => {
		try {
			const admin = await instructorId(pool);
			if (req.user.is_admin) return res.json({ instructor_id: admin, is_admin: true });
			// ?with=ID: the person this member is looking at; members write to
			// other members as usual, and to any admin only as a reply
			const withId = Number(req.query.with) || admin;
			const target = withId === admin || (await isAdmin(pool, withId)) ? withId : null;
			const [direct, qa] = await Promise.all([
				target ? directStatus(pool, req.user.id, target) : null,
				qaStatus(pool, req.user.id),
			]);
			return res.json({
				instructor_id: admin,
				with_instructor: !!target,
				direct,
				// Where a practice question goes: the monthly Q&A (Pass holders), a
				// free feedback question (free period), or the Series Pass offer
				practice: qa.eligible ? 'qa' : qa.pass_open ? 'pass_offer' : 'free_feedback',
				qa,
			});
		} catch (err) {
			console.error('Instructor status failed:', err.message);
			return res.status(500).json({ error: 'Could not load messaging options' });
		}
	});

	app.post('/support', authenticationToken, async (req, res) => {
		try {
			const b = req.body || {};
			const category = CATEGORIES[b.category] ? b.category : null;
			const subject = clip(b.subject, 200);
			const description = clip(b.description, 5000);
			if (!category) return res.status(400).json({ error: 'Choose what this is about.' });
			if (!subject || !description) return res.status(400).json({ error: 'Add a subject and a description.' });
			if ((await recentCount(pool, req.user.id, 'support', '1 hour')) >= SUPPORT_PER_HOUR) {
				return res.status(429).json({ error: "You've sent several requests in the last hour. Please wait a little before sending another." });
			}
			const me = (await pool.query('SELECT id, name, email FROM users WHERE id = $1', [req.user.id])).rows[0];
			const steps = clip(b.steps_to_reproduce, 3000);
			const text = [
				'**Support Request**',
				'',
				`**Category:** ${CATEGORIES[category]}`,
				`**Priority:** ${PRIORITIES[b.priority] || PRIORITIES.medium}`,
				`**Subject:** ${subject}`,
				'',
				'**Description:**',
				description,
				...(steps ? ['', '**Steps to Reproduce:**', steps] : []),
				'',
				'**User Information:**',
				`- Name: ${me?.name || ''}`,
				`- Email: ${me?.email || ''}`,
				`- User ID: ${req.user.id}`,
				`- Browser: ${clip(b.browser, 300)}`,
			].join('\n');
			const message = await deliver(pool, req.user.id, text, 'support');
			return res.status(201).json({ ok: true, message_id: message.id });
		} catch (err) {
			console.error('Support request failed:', err.message);
			return res.status(500).json({ error: 'Could not send your request. Please try again.' });
		}
	});

	app.post('/messages/feedback-question', authenticationToken, async (req, res) => {
		try {
			const text = clip(req.body?.text, 5000);
			if (text.length < 10) return res.status(400).json({ error: 'Write your question (at least a sentence).' });
			const qa = await qaStatus(pool, req.user.id);
			if (qa.eligible) return res.status(409).json({ error: 'Use your Series Pass Q&A for practice questions.', code: 'use_qa' });
			if (qa.pass_open) {
				return res.status(402).json({ error: 'Feedback on practice questions is part of the Series Pass.', code: 'pass_offer' });
			}
			if ((await recentCount(pool, req.user.id, 'feedback', '1 day')) >= FEEDBACK_PER_DAY) {
				return res.status(429).json({ error: `You can send up to ${FEEDBACK_PER_DAY} feedback questions a day.` });
			}
			const message = await deliver(pool, req.user.id, `Feedback question (free period)\n\n${text}`, 'feedback');
			return res.status(201).json({ ok: true, message_id: message.id });
		} catch (err) {
			console.error('Feedback question failed:', err.message);
			return res.status(500).json({ error: 'Could not send your question. Please try again.' });
		}
	});

	const userId = (req) => Number(req.params.id);
	app.get('/admin/users/:id/messaging', authenticationToken, requireAdmin, async (req, res) => {
		const r = await pool.query(
			`SELECT CASE WHEN ${RESTRICTED_SQL('u')} THEN u.messaging_restricted_at END AS messaging_restricted_at,
			   CASE WHEN ${RESTRICTED_SQL('u')} THEN u.messaging_restricted_reason END AS messaging_restricted_reason,
			   CASE WHEN ${RESTRICTED_SQL('u')} THEN u.messaging_restricted_at + INTERVAL '${RESTRICT_DAYS} days' END AS restricted_until,
			   (SELECT COUNT(*) FROM messages m WHERE m.sender_id = u.id AND m.feedback_flagged_by IS NOT NULL
			      AND m.feedback_flagged_at > NOW() - INTERVAL '30 days')::int AS flags_30_days
			 FROM users u WHERE u.id = $1`,
			[userId(req)]
		);
		if (!r.rows[0]) return res.status(404).json({ error: 'Member not found' });
		return res.json(r.rows[0]);
	});
	app.put('/admin/users/:id/messaging', authenticationToken, requireAdmin, async (req, res) => {
		const r = await pool.query(
			`UPDATE users SET messaging_restricted_at = NOW(), messaging_restricted_reason = 'admin'
			 WHERE id = $1 AND NOT is_admin
			 RETURNING messaging_restricted_at, messaging_restricted_reason,
			   messaging_restricted_at + INTERVAL '${RESTRICT_DAYS} days' AS restricted_until`,
			[userId(req)]
		);
		if (!r.rows[0]) return res.status(404).json({ error: 'Member not found' });
		return res.json(r.rows[0]);
	});
	app.delete('/admin/users/:id/messaging', authenticationToken, requireAdmin, async (req, res) => {
		const r = await pool.query(
			`UPDATE users SET messaging_restricted_at = NULL, messaging_restricted_reason = NULL
			 WHERE id = $1 RETURNING messaging_restricted_at, messaging_restricted_reason, NULL::timestamptz AS restricted_until`,
			[userId(req)]
		);
		if (!r.rows[0]) return res.status(404).json({ error: 'Member not found' });
		return res.json(r.rows[0]);
	});
};

module.exports = { messaging_topics_route, CATEGORIES };
