const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { rateLimit, clientIp } = require('../utilis/rateLimit');
const { sendMail, isConfigured } = require('../utilis/mailer');
const { escapeHtml } = require('../utilis/newsletterTemplate');
const { forgetSignInCheck } = require('../middleware/auth');

/**
 * Forgot password: a one-time link sent to the account's email, good for an
 * hour. Replaces the old security-question reset, which showed a temporary
 * password on screen to anyone who knew a username, city and country.
 *
 * POST /user/forgot-password { email } -> always the same answer (doesn't say
 *   whether the email has an account)
 * POST /user/reset-password { token, password } -> sets the new password
 */
const LINK_MINUTES = 60;
const PASSWORD = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
const PASSWORD_RULE =
	'Password must be at least 8 characters long, contain one uppercase letter, one lowercase letter, one number, and one special character (@$!%*?&)';
const SITE_URL = () => (process.env.FRONTEND_URL || 'https://www.jingwupai.org').replace(/\/$/, '');
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const GENERIC = "If an account uses that email, we've sent it a link to reset the password. The link works for one hour.";

const renderEmail = (name, link) => {
	const html = `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f6f4f0;font-family:Arial,Helvetica,sans-serif;color:#333;">
<div style="max-width:520px;margin:0 auto;background:#fff;border-radius:8px;padding:28px;">
<p style="margin:0 0 16px;font-size:16px;line-height:1.5;">Hello ${escapeHtml(name || '')},</p>
<p style="margin:0 0 16px;font-size:16px;line-height:1.5;">Someone asked to reset the password for your Jing Wu Method Online account. To choose a new password, use this button. It works once, for one hour.</p>
<p style="margin:0 0 24px;"><a href="${escapeHtml(link)}" style="display:inline-block;background:#b45309;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:bold;">Reset my password</a></p>
<p style="margin:0;font-size:13px;color:#777;line-height:1.5;">If you didn't ask for this, you can ignore this email; your password stays the same.</p>
</div></body></html>`;
	const text = `Hello ${name || ''},\n\nSomeone asked to reset the password for your Jing Wu Method Online account. To choose a new password, open this link. It works once, for one hour:\n\n${link}\n\nIf you didn't ask for this, you can ignore this email; your password stays the same.`;
	return { html, text };
};

const password_reset_links_route = (app) => {
	const pool = app.locals.pool;
	// Per IP; and per email below, so one address can't be flooded
	const perIp = rateLimit({ windowMs: 15 * 60 * 1000, max: 5 });
	const resetPerIp = rateLimit({ windowMs: 15 * 60 * 1000, max: 10 });
	const perEmail = new Map();

	app.post('/user/forgot-password', perIp, async (req, res) => {
		const email = String(req.body?.email || '').trim().toLowerCase();
		if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter your email address.' });
		try {
			const now = Date.now();
			const recent = (perEmail.get(email) || []).filter((t) => now - t < 60 * 60 * 1000);
			if (recent.length >= 3) return res.json({ message: GENERIC });
			perEmail.set(email, [...recent, now]);

			const user = (
				await pool.query('SELECT id, name, email FROM users WHERE LOWER(email) = $1 AND is_active = true LIMIT 1', [email])
			).rows[0];
			if (user && isConfigured()) {
				const token = crypto.randomBytes(32).toString('base64url');
				// One live link at a time
				await pool.query('UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL', [user.id]);
				await pool.query(
					`INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, requested_ip)
					 VALUES ($1, $2, NOW() + make_interval(mins => $3), $4)`,
					[user.id, hashToken(token), LINK_MINUTES, clientIp(req)]
				);
				const { html, text } = renderEmail(user.name, `${SITE_URL()}/app/reset-password?token=${token}`);
				await sendMail({ to: user.email, subject: 'Reset your Jing Wu password', html, text });
			}
			return res.json({ message: GENERIC });
		} catch (err) {
			console.error('Forgot password failed:', err.message);
			return res.status(500).json({ error: 'Could not send the email. Please try again.' });
		}
	});

	app.post('/user/reset-password', resetPerIp, async (req, res) => {
		const token = String(req.body?.token || '');
		const password = String(req.body?.password || '');
		if (!token) return res.status(400).json({ error: 'This reset link is missing its code. Please request a new one.' });
		if (!PASSWORD.test(password)) return res.status(400).json({ error: PASSWORD_RULE });
		try {
			const row = (
				await pool.query(
					`UPDATE password_reset_tokens SET used_at = NOW()
					 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
					 RETURNING user_id`,
					[hashToken(token)]
				)
			).rows[0];
			if (!row) return res.status(400).json({ error: 'This reset link has expired or was already used. Please request a new one.' });
			const hash = bcrypt.hashSync(password + `${process.env.PEPPER}`, parseInt(`${process.env.SALT_ROUNDS}`));
			await pool.query('UPDATE users SET password = $1, updated_at = NOW() WHERE id = $2', [hash, row.user_id]);
			await pool.query('UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL', [row.user_id]);
			// Older sign-ins (on any device) stop working now
			forgetSignInCheck(row.user_id);
			return res.json({ message: 'Your password is changed. You can sign in now.' });
		} catch (err) {
			console.error('Reset password failed:', err.message);
			return res.status(500).json({ error: 'Could not change the password. Please try again.' });
		}
	});
};

module.exports = { password_reset_links_route };
