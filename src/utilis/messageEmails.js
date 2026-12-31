const { sendMail, isConfigured } = require('./mailer');
const { escapeHtml } = require('./newsletterTemplate');

/**
 * "You have a new message": one email per unread batch. If the recipient still
 * has an earlier unread message from the same person in that conversation,
 * they were already told, so no second email. The message itself isn't in the
 * email (it stays on the site).
 */
const SITE_URL = () => (process.env.FRONTEND_URL || 'https://www.jingwupai.org').replace(/\/$/, '');

const notifyNewMessage = async (pool, message, recipientId) => {
	if (!isConfigured()) return;
	const earlier = await pool.query(
		`SELECT 1 FROM messages WHERE conversation_id = $1 AND sender_id = $2 AND id < $3 AND message_status = 'sent' LIMIT 1`,
		[message.conversation_id, message.sender_id, message.id]
	);
	if (earlier.rowCount) return;
	const people = await pool.query('SELECT id, name, email, is_active FROM users WHERE id = ANY($1)', [
		[message.sender_id, recipientId],
	]);
	const sender = people.rows.find((u) => u.id === message.sender_id);
	const to = people.rows.find((u) => u.id === recipientId);
	if (!sender || !to?.email || to.is_active === false) return;

	// Straight to the conversation's folder (Feedback, Support or Messages)
	const folder = (await pool.query('SELECT folder FROM conversations WHERE id = $1', [message.conversation_id])).rows[0]?.folder;
	const link = `${SITE_URL()}/app/messages${folder && folder !== 'direct' ? `?folder=${folder}` : ''}`;
	const name = sender.name || 'Someone';
	const subject = `New message from ${name}`;
	const html = `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f6f4f0;font-family:Arial,Helvetica,sans-serif;color:#333;">
<div style="max-width:520px;margin:0 auto;background:#fff;border-radius:8px;padding:28px;">
<p style="margin:0 0 16px;font-size:16px;line-height:1.5;">You have a new message from <strong>${escapeHtml(name)}</strong> on Jing Wu Method Online.</p>
<p style="margin:0 0 24px;"><a href="${escapeHtml(link)}" style="display:inline-block;background:#b45309;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:bold;">Open Messages</a></p>
<p style="margin:0;font-size:12px;color:#888;line-height:1.5;">Jing Wu Pai · Automated notice. You get one email when a new message arrives; more messages in the same conversation won't send another until you've read it.</p>
</div></body></html>`;
	const text = `You have a new message from ${name} on Jing Wu Method Online.\n\nOpen Messages: ${link}\n\nJing Wu Pai · Automated notice. You get one email when a new message arrives; more messages in the same conversation won't send another until you've read it.`;
	await sendMail({ to: to.email, subject, html, text });
};

module.exports = { notifyNewMessage };
