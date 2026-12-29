const { authenticationToken, requireAdmin } = require('../middleware/auth');
const { MembershipStore } = require('../models/membership');
const { qaStatus } = require('./membershipQa');
const { restrictIfRepeated } = require('../utilis/instructorMessaging');

/**
 * Admin flags a member's message as a request for personal feedback. The
 * member then sees an automated notice under it, chosen by their Series Pass:
 * - free_period: no Pass, and the Pass is switched off ("free mode"): answered
 *   for now, but questions like it need the Series Pass once the free period ends;
 * - no_pass: feedback comes with the Series Pass (and an offer to join);
 * - offer_qa: count this question toward this month's Q&A (up to 4 more);
 * - quota_used: this month's Q&A is used, and when it renews.
 * The member's answer (used the Q&A, or not now) is kept for the admin.
 */
const FLAG_FIELDS = `id, feedback_flagged_at, feedback_flag_case, feedback_flag_plan,
	feedback_flag_renews_on, feedback_flag_response, feedback_flag_responded_at`;

const message_feedback_flags_route = (app) => {
	const pool = app.locals.pool;
	const id = (req) => parseInt(req.params.id, 10);

	/** A message the admin can flag: in the admin's conversation, sent by a member */
	const flaggable = async (messageId, adminId) =>
		(
			await pool.query(
				`SELECT m.id, m.sender_id FROM messages m
				 JOIN conversations c ON c.id = m.conversation_id
				 JOIN users u ON u.id = m.sender_id
				 WHERE m.id = $1 AND ($2 = c.user1_id OR $2 = c.user2_id) AND c.folder = 'direct'
				   AND m.sender_id <> $2 AND NOT u.is_admin`,
				[messageId, adminId]
			)
		).rows[0];

	app.put('/admin/messages/:id/feedback-flag', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const message = await flaggable(id(req), req.user.id);
			if (!message) return res.status(404).json({ error: 'Message not found' });
			const status = await qaStatus(pool, message.sender_id);
			const plan = status.eligible ? await new MembershipStore(pool).planWithAccess(message.sender_id) : null;
			const flagCase = !status.eligible
				? status.pass_open
					? 'no_pass'
					: 'free_period'
				: status.used
				? 'quota_used'
				: 'offer_qa';
			const r = await pool.query(
				`UPDATE messages SET feedback_flagged_at = NOW(), feedback_flagged_by = $2, feedback_flag_case = $3,
				   feedback_flag_plan = $4, feedback_flag_renews_on = $5,
				   feedback_flag_response = NULL, feedback_flag_responded_at = NULL
				 WHERE id = $1 RETURNING ${FLAG_FIELDS}`,
				[message.id, req.user.id, flagCase, plan, status.eligible ? status.next_on : null]
			);
			// The second flag in 30 days turns this member's direct messaging off
			const restricted = await restrictIfRepeated(pool, message.sender_id);
			return res.json({ ...r.rows[0], messaging_restricted: restricted || undefined });
		} catch (err) {
			console.error('Feedback flag failed:', err.message);
			return res.status(500).json({ error: 'Could not flag the message' });
		}
	});

	app.delete('/admin/messages/:id/feedback-flag', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const message = await flaggable(id(req), req.user.id);
			if (!message) return res.status(404).json({ error: 'Message not found' });
			const r = await pool.query(
				`UPDATE messages SET feedback_flagged_at = NULL, feedback_flagged_by = NULL, feedback_flag_case = NULL,
				   feedback_flag_plan = NULL, feedback_flag_renews_on = NULL,
				   feedback_flag_response = NULL, feedback_flag_responded_at = NULL
				 WHERE id = $1 RETURNING ${FLAG_FIELDS}`,
				[message.id]
			);
			return res.json(r.rows[0]);
		} catch (err) {
			console.error('Feedback unflag failed:', err.message);
			return res.status(500).json({ error: 'Could not remove the flag' });
		}
	});

	/** Member: "Not now" on the offer to count the question toward the monthly Q&A */
	app.put('/messages/:id/feedback-flag/decline', authenticationToken, async (req, res) => {
		try {
			const r = await pool.query(
				`UPDATE messages SET feedback_flag_response = 'declined', feedback_flag_responded_at = NOW()
				 WHERE id = $1 AND sender_id = $2 AND feedback_flagged_at IS NOT NULL
				   AND feedback_flag_response IS NULL
				 RETURNING ${FLAG_FIELDS}`,
				[id(req), req.user.id]
			);
			if (!r.rowCount) return res.status(404).json({ error: 'Nothing to answer here' });
			return res.json(r.rows[0]);
		} catch (err) {
			console.error('Feedback flag decline failed:', err.message);
			return res.status(500).json({ error: 'Could not save your answer' });
		}
	});
};

module.exports = { message_feedback_flags_route };
