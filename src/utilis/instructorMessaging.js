// utilis/instructorMessaging.js

/**
 * What members can send the instructor (admin) directly. Messaging is for
 * help: site, account and billing questions go through the Support page,
 * practice and course questions through feedback (Series Pass Q&A, or during
 * the free period a feedback question). Direct messages are replies only:
 * each personal message from the instructor allows one reply, within 14 days.
 * Automatic messages (the welcome, notices) allow none.
 *
 * Two feedback flags in 30 days turn direct messaging off for that member
 * for 30 days (the admin can also switch it off, for 30 days, or back on
 * sooner). While it's off the instructor is hidden from their Messages
 * folder; their Feedback and Support folders stay open.
 */
const REPLY_DAYS = 14;
const FLAGS_TO_RESTRICT = 2;
const FLAG_WINDOW_DAYS = 30;
/** How long direct messaging stays off */
const RESTRICT_DAYS = 30;

/** SQL: this users row's messaging-off is still in effect */
const RESTRICTED_SQL = (alias = 'users') =>
	`(${alias}.messaging_restricted_at IS NOT NULL AND ${alias}.messaging_restricted_at > NOW() - INTERVAL '${RESTRICT_DAYS} days')`;

/** The member's messaging-off, if in effect: { restricted, restricted_until } */
const restriction = async (pool, memberId) => {
	const r = (
		await pool.query(
			`SELECT ${RESTRICTED_SQL()} AS restricted,
			   messaging_restricted_at + INTERVAL '${RESTRICT_DAYS} days' AS restricted_until
			 FROM users WHERE id = $1`,
			[memberId]
		)
	).rows[0];
	return { restricted: !!r?.restricted, restricted_until: r?.restricted ? r.restricted_until : null };
};

/** The instructor everyone's Support and feedback go to (the first admin) */
const instructorId = async (pool) =>
	(await pool.query('SELECT id FROM users WHERE is_admin = true ORDER BY created_at ASC, id ASC LIMIT 1')).rows[0]?.id || null;

const isAdmin = async (pool, userId) =>
	!!(await pool.query('SELECT 1 FROM users WHERE id = $1 AND is_admin = true', [userId])).rows.length;

/**
 * Can this member send a direct message to this admin right now?
 * { allowed, restricted, reply_to_id, reply_until }
 */
const directStatus = async (pool, memberId, adminId) => {
	const { restricted, restricted_until } = await restriction(pool, memberId);
	const open = (
		await pool.query(
			`SELECT a.id, a.sent_at + make_interval(days => $3) AS reply_until
			 FROM conversations c
			 JOIN messages a ON a.conversation_id = c.id
			 WHERE ((c.user1_id = $1 AND c.user2_id = $2) OR (c.user1_id = $2 AND c.user2_id = $1)) AND c.folder = 'direct'
			   AND a.sender_id = $2 AND a.source IS NULL AND a.text <> '[Message deleted]'
			   AND a.sent_at > NOW() - make_interval(days => $3)
			   AND NOT EXISTS (
			     SELECT 1 FROM messages r
			     WHERE r.conversation_id = c.id AND r.sender_id = $1 AND r.source IS NULL AND r.id > a.id
			   )
			 ORDER BY a.id DESC LIMIT 1`,
			[memberId, adminId, REPLY_DAYS]
		)
	).rows[0];
	return {
		allowed: !restricted && !!open,
		restricted,
		restricted_until,
		reply_to_id: open?.id || null,
		reply_until: open?.reply_until || null,
	};
};

/** After a flag: two in 30 days turns direct messaging off */
const restrictIfRepeated = async (pool, memberId) => {
	const n = Number(
		(
			await pool.query(
				`SELECT COUNT(*) FROM messages
				 WHERE sender_id = $1 AND feedback_flagged_by IS NOT NULL
				   AND feedback_flagged_at > NOW() - make_interval(days => $2)`,
				[memberId, FLAG_WINDOW_DAYS]
			)
		).rows[0].count
	);
	if (n < FLAGS_TO_RESTRICT) return false;
	const r = await pool.query(
		`UPDATE users SET messaging_restricted_at = NOW(), messaging_restricted_reason = 'flags'
		 WHERE id = $1 AND NOT ${RESTRICTED_SQL()} RETURNING id`,
		[memberId]
	);
	return r.rowCount > 0;
};

module.exports = { REPLY_DAYS, RESTRICT_DAYS, RESTRICTED_SQL, instructorId, isAdmin, directStatus, restriction, restrictIfRepeated };
