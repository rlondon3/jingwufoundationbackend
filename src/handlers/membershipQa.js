const { MembershipStore } = require('../models/membership');
const { BookingsStore } = require('../models/booking');
const { MessageStore } = require('../models/message');
const { broadcastNewMessage } = require('./messageEvents');
const { authenticationToken } = require('../middleware/auth');
const { sendMail, isConfigured } = require('../utilis/mailer');
const { escapeHtml, COLORS, FONT, SANS } = require('../utilis/newsletterTemplate');

/**
 * The Series Pass's monthly Q&A session: Written Guidance (up to 5 written
 * questions), one per calendar month (Pacific), no carry-over. The questions
 * go to the instructor in Messages, by email (Amazon SES, replies go to the
 * member) and as a booking in Booking Management.
 */

const SITE_URL = () => (process.env.FRONTEND_URL || 'https://www.jingwupai.org').replace(/\/$/, '');
/** Where the instructor gets Q&A emails: QA_NOTIFY_EMAIL, else the newsletter reply inbox */
const NOTIFY_TO = () => process.env.QA_NOTIFY_EMAIL || process.env.NEWSLETTER_REPLY_TO || 'admin@jingwupai.org';

/** This month and the first day of next month, Pacific */
const pacificMonth = (now = new Date()) => {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit' })
			.formatToParts(now)
			.map((p) => [p.type, p.value])
	);
	const year = Number(parts.year);
	const month = Number(parts.month);
	const next = month === 12 ? { y: year + 1, m: 1 } : { y: year, m: month + 1 };
	return {
		key: `${year}-${String(month).padStart(2, '0')}`,
		next: `${next.y}-${String(next.m).padStart(2, '0')}-01`,
	};
};

const LIMITS = { field: 2000, question: 2000 };
const clean = (v, max) => String(v ?? '').trim().slice(0, max);

/** The member's monthly Q&A: whether they have one, and whether it's used */
const qaStatus = async (pool, userId) => {
	const store = new MembershipStore(pool);
	const plan = await store.planWithAccess(userId);
	if (!plan) {
		// Whether anyone can join right now (the Series Pass switched on, with a price)
		const s = await store.settings();
		return { eligible: false, pass_open: !!(s.available || s.yearly_available) };
	}
	const { key, next } = pacificMonth();
	const used = await pool.query(
		'SELECT created_at FROM membership_qa_sessions WHERE user_id = $1 AND month = $2',
		[userId, key]
	);
	return { eligible: true, plan, used: used.rowCount > 0, used_at: used.rows[0]?.created_at || null, next_on: next };
};

const renderEmail = ({ member, q, link }) => {
	const row = (label, value) =>
		value
			? `<p style="margin:0 0 14px;font-family:${SANS};font-size:15px;line-height:1.5;color:${COLORS.text || '#333'};"><strong>${escapeHtml(label)}</strong><br>${escapeHtml(value).replace(/\n/g, '<br>')}</p>`
			: '';
	const html = `<div style="max-width:620px;margin:0 auto;padding:24px;">
<h1 style="margin:0 0 6px;font-family:${FONT};font-size:22px;color:${COLORS.heading || '#222'};">Series Pass Q&amp;A from ${escapeHtml(member.name)}</h1>
<p style="margin:0 0 20px;font-family:${SANS};font-size:14px;color:#666;">${escapeHtml(member.email)} · reply to this email, or answer in Messages.</p>
${row('Current level', q.current_level)}
${row('How long practicing', q.practice_duration)}
${row('Main challenges', q.main_challenges)}
${q.questions.map((text, i) => row(`Question ${i + 1}`, text)).join('')}
${row('Additional context', q.additional_context)}
<p style="margin:24px 0 0;font-family:${SANS};font-size:14px;"><a href="${escapeHtml(link)}" style="color:${COLORS.accent || '#b45309'};">Open Messages</a></p>
</div>`;
	const text = [
		`Series Pass Q&A from ${member.name} (${member.email})`,
		'',
		q.current_level && `Current level: ${q.current_level}`,
		q.practice_duration && `How long practicing: ${q.practice_duration}`,
		q.main_challenges && `Main challenges: ${q.main_challenges}`,
		'',
		...q.questions.map((t, i) => `${i + 1}. ${t}`),
		q.additional_context && `\nAdditional context: ${q.additional_context}`,
		'',
		`Reply to this email, or answer in Messages: ${link}`,
	]
		.filter((l) => l !== false && l !== undefined && l !== null)
		.join('\n');
	return { html, text };
};

const membership_qa_route = (app) => {
	const pool = app.locals.pool;

	/** GET /membership/qa: { eligible, used, next_on } for the signed-in member */
	app.get('/membership/qa', authenticationToken, async (req, res) => {
		try {
			return res.json(await qaStatus(pool, req.user.id));
		} catch (err) {
			console.error('Membership Q&A status failed:', err.message);
			return res.status(500).json({ error: 'Could not load your Q&A session.' });
		}
	});

	/**
	 * POST /membership/qa { current_level, practice_duration, main_challenges,
	 * questions: string[1..5], additional_context }: send this month's session.
	 */
	app.post('/membership/qa', authenticationToken, async (req, res) => {
		const userId = req.user.id;
		try {
			const status = await qaStatus(pool, userId);
			if (!status.eligible) return res.status(403).json({ error: 'The monthly Q&A session comes with the Series Pass.' });
			const body = req.body || {};
			const q = {
				current_level: clean(body.current_level, LIMITS.field),
				practice_duration: clean(body.practice_duration, LIMITS.field),
				main_challenges: clean(body.main_challenges, LIMITS.field),
				additional_context: clean(body.additional_context, LIMITS.field),
				questions: (Array.isArray(body.questions) ? body.questions : [])
					.map((t) => clean(t, LIMITS.question))
					.filter(Boolean)
					.slice(0, 5),
			};
			if (!q.questions.length) return res.status(400).json({ error: 'Write at least one question.' });

			const member = (await pool.query('SELECT id, name, email FROM users WHERE id = $1', [userId])).rows[0];
			// Sent from a message the admin flagged as a feedback request: that question counts toward this session
			const fromMessageId = parseInt(body.from_message_id, 10) || null;
			const fromMessage = fromMessageId
				? (
						await pool.query(
							`SELECT id FROM messages WHERE id = $1 AND sender_id = $2
							   AND feedback_flagged_at IS NOT NULL AND feedback_flag_response IS DISTINCT FROM 'used_qa'`,
							[fromMessageId, userId]
						)
				  ).rows[0]
				: null;
			const { key, next } = pacificMonth();

			// Claim this month's session first: the unique key stops a second one
			const claim = await pool.query(
				`INSERT INTO membership_qa_sessions (user_id, month) VALUES ($1, $2)
				 ON CONFLICT (user_id, month) DO NOTHING RETURNING id`,
				[userId, key]
			);
			if (!claim.rowCount) {
				return res.status(409).json({ error: "You've used this month's Q&A session.", next_on: next });
			}

			if (fromMessage) {
				await pool.query(
					`UPDATE messages SET feedback_flag_response = 'used_qa', feedback_flag_responded_at = NOW() WHERE id = $1`,
					[fromMessage.id]
				);
			}

			const notes = [
				'[Series Pass monthly Q&A]',
				q.current_level && `Current level: ${q.current_level}`,
				q.practice_duration && `How long practicing: ${q.practice_duration}`,
				q.main_challenges && `Main challenges: ${q.main_challenges}`,
				'',
				...q.questions.map((t, i) => `${i + 1}. ${t}`),
				q.additional_context && `\nAdditional context: ${q.additional_context}`,
			]
				.filter((l) => l !== false && l !== null && l !== undefined)
				.join('\n');

			let booking = null;
			try {
				const now = new Date();
				booking = await new BookingsStore(pool).createBooking({
					appointment_type: 'written_guidance',
					full_name: member.name,
					email: member.email,
					start_time: now.toISOString(),
					end_time: new Date(now.getTime() + 60 * 1000).toISOString(),
					notes,
					user_id: userId,
				});
				await pool.query('UPDATE membership_qa_sessions SET booking_id = $2 WHERE id = $1', [claim.rows[0].id, booking.id]);
			} catch (err) {
				// The session is claimed; Messages and email still carry the questions
				console.error('Membership Q&A: booking record failed:', err.message);
			}

			// To the instructor in Messages
			const admin = (await pool.query('SELECT id FROM users WHERE is_admin = true ORDER BY created_at ASC LIMIT 1')).rows[0];
			if (admin) {
				try {
					const message = await new MessageStore(pool).sendMessage(
						userId,
						admin.id,
						`Series Pass Q&A (${key})\n\n${notes.replace('[Series Pass monthly Q&A]\n', '')}`,
						fromMessage?.id || null,
						null,
						'qa'
					);
					broadcastNewMessage(admin.id, { conversationId: message.conversation_id, message });
				} catch (err) {
					console.error('Membership Q&A: message failed:', err.message);
				}
			}

			// And by email (Amazon SES); replies go to the member
			if (isConfigured()) {
				const { html, text } = renderEmail({ member, q, link: `${SITE_URL()}/app/messages` });
				sendMail({
					to: NOTIFY_TO(),
					subject: `Series Pass Q&A from ${member.name}`,
					html,
					text,
					replyTo: member.email,
				}).catch((err) => console.error('Membership Q&A: email failed:', err.message));
			}

			return res.status(201).json({ ...(await qaStatus(pool, userId)), booking_id: booking?.id || null });
		} catch (err) {
			console.error('Membership Q&A failed:', err.message);
			return res.status(500).json({ error: 'Could not send your questions. Please try again.' });
		}
	});
};

module.exports = { membership_qa_route, pacificMonth, qaStatus };
