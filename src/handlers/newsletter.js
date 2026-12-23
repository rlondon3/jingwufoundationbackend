// handlers/newsletter.js
require('dotenv').config();
const crypto = require('crypto');
const { NewsStore } = require('../models/news');
const { authenticationToken, requireAdmin } = require('../middleware/auth');
const { sendMail, isConfigured } = require('../utilis/mailer');
const { renderNewsletter, escapeHtml } = require('../utilis/newsletterTemplate');
const {
	generateGiftCode,
	giftKey,
	renderWelcomeEmail,
	isDisposableEmail,
	hashIp,
	getGiftOffer,
	GIFTS_PER_IP,
	GIFT_IP_WINDOW_DAYS,
} = require('../utilis/newsletterGift');
const { rateLimit, clientIp } = require('../utilis/rateLimit');
const {
	claimLaunchCode,
	releaseLaunchCode,
	anyNewsletterLaunchCode,
} = require('../utilis/courseLaunchCode');
const { emailSchema } = require('./shopPurchases');

/**
 * Newsletter Handlers - email a news article to every community member
 */

// Delay between sends so we stay under provider rate limits
const SEND_DELAY_MS = parseInt(process.env.NEWSLETTER_SEND_DELAY_MS || '400');

const frontendUrl = () => process.env.FRONTEND_URL || 'https://jingwupai.org';

// Public URL of this API, used for unsubscribe links. A scheduled send has
// no request to read it from
// Never built from the request's Host header (a client can set that)
const apiUrl = () =>
	process.env.API_PUBLIC_URL ||
	(process.env.NODE_ENV === 'production' ? 'https://api.jingwupai.org' : `http://localhost:${process.env.PORT || 3000}`);

// Members are identified by user id; shop buyers (no account) by email
const tokenSubject = (recipient) =>
	recipient.id ? String(recipient.id) : `email:${recipient.email}`;

const unsubscribeToken = (subject) =>
	crypto
		.createHmac('sha256', process.env.TOKEN_SECRET)
		.update(`newsletter-unsubscribe:${subject}`)
		.digest('hex');

const isValidToken = (subject, token) => {
	if (!subject || typeof token !== 'string') return false;
	const expected = Buffer.from(unsubscribeToken(subject));
	const given = Buffer.from(token);
	return expected.length === given.length && crypto.timingSafeEqual(expected, given);
};

const unsubscribeLink = (req, recipient) => {
	if (!recipient) return `${apiUrl(req)}/newsletter/unsubscribe?test=1`;
	const who = recipient.id ? `u=${recipient.id}` : `e=${encodeURIComponent(recipient.email)}`;
	return `${apiUrl(req)}/newsletter/unsubscribe?${who}&t=${unsubscribeToken(tokenSubject(recipient))}`;
};

// recipient: { id, email } for a member, { id: null, email } for a shop
// buyer, or null for a test send
const buildEmail = (req, article, recipient) => {
	const unsubscribeUrl = unsubscribeLink(req, recipient);
	const email = renderNewsletter(article, {
		unsubscribeUrl,
		isMember: !recipient || Boolean(recipient.id),
	});
	email.headers = recipient
		? {
				'List-Unsubscribe': `<${unsubscribeUrl}>`,
				'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
		  }
		: undefined;
	return email;
};

// Leave out a thumbnail that no longer loads rather than email a broken image
const withWorkingThumbnail = async (article) => {
	if (!article?.thumbnail_url) return article;
	try {
		const res = await fetch(article.thumbnail_url, { method: 'HEAD' });
		if (res.ok) return article;
	} catch (error) {
		// fall through
	}
	console.warn(`Newsletter: dropping unreachable thumbnail ${article.thumbnail_url}`);
	return { ...article, thumbnail_url: null };
};

// Subscribed members, plus shop buyers who opted in at checkout and people
// who signed up on the website, if they aren't members (a member's own
// settings decide for them)
const getRecipients = async (pool) => {
	const res = await pool.query(
		`SELECT id, email FROM users
		 WHERE is_active = true AND newsletter_unsubscribed_at IS NULL
		 UNION ALL
		 SELECT NULL, b.email FROM (
		   SELECT LOWER(buyer_email) AS email FROM stripe_orders
		   WHERE newsletter_opt_in AND status = 'completed' AND buyer_email IS NOT NULL
		   UNION
		   SELECT LOWER(buyer_email) FROM paypal_orders
		   WHERE newsletter_opt_in AND payment_status = 'COMPLETED' AND buyer_email IS NOT NULL
		   UNION
		   SELECT email FROM newsletter_subscribers WHERE unsubscribed_at IS NULL
		 ) b
		 WHERE NOT EXISTS (SELECT 1 FROM users u WHERE LOWER(u.email) = b.email)
		 ORDER BY id NULLS LAST, email`
	);
	return res.rows;
};

// ========================
// ADMIN HANDLERS
// ========================

/**
 * Rendered email HTML for previewing in the admin panel
 * GET /admin/news/:id/newsletter/preview
 */
const preview = async (req, res) => {
	try {
		const store = new NewsStore(req.app.locals.pool);
		const found = await store.show(parseInt(req.params.id));
		if (!found) {
			return res.status(404).json({ error: 'News article not found' });
		}
		const article = await withWorkingThumbnail(found);
		const { html } = buildEmail(req, article, { id: req.user.id, email: req.user.email });
		return res.status(200).type('html').send(html);
	} catch (error) {
		console.error('Newsletter preview error:', error);
		return res.status(500).json({ error: 'Failed to render newsletter' });
	}
};

/**
 * How many members a newsletter would go to
 * GET /admin/newsletter/audience
 */
const audience = async (req, res) => {
	try {
		const recipients = await getRecipients(req.app.locals.pool);
		return res.status(200).json({
			count: recipients.length,
			members: recipients.filter((r) => r.id).length,
			buyers: recipients.filter((r) => !r.id).length,
			email_configured: isConfigured(),
		});
	} catch (error) {
		console.error('Newsletter audience error:', error);
		return res.status(500).json({ error: 'Failed to count newsletter audience' });
	}
};

/**
 * Send one copy to a single address (defaults to the admin's own email)
 * POST /admin/news/:id/newsletter/test
 */
const sendTest = async (req, res) => {
	try {
		if (!isConfigured()) {
			return res.status(503).json({ error: 'Email is not configured on the server' });
		}
		const to = req.body?.email || req.user.email;
		if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
			return res.status(400).json({ error: 'A valid email address is required' });
		}

		const store = new NewsStore(req.app.locals.pool);
		const found = await store.show(parseInt(req.params.id));
		if (!found) {
			return res.status(404).json({ error: 'News article not found' });
		}
		const article = await withWorkingThumbnail(found);

		const { subject, html, text } = buildEmail(req, article, null);
		await sendMail({ to, subject: `[TEST] ${subject}`, html, text });

		return res.status(200).json({ message: `Test email sent to ${to}` });
	} catch (error) {
		console.error('Newsletter test send error:', error);
		return res.status(500).json({ error: `Failed to send test email: ${error.message}` });
	}
};

/**
 * Email a published article to every subscriber, once. The send is claimed
 * atomically, so a double click or the scheduler can't send it twice.
 * Resolves with the recipient count as soon as sending starts (`started`);
 * `done` resolves when every email has gone. Throws a NewsletterError when
 * the article can't be sent.
 */
class NewsletterError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.status = status;
	}
}

const startNewsletter = async (pool, id, req = null) => {
	if (!isConfigured()) throw new NewsletterError('Email is not configured on the server', 503);

	const claim = await pool.query(
		`UPDATE news SET newsletter_sent_at = CURRENT_TIMESTAMP, scheduled_at = NULL, scheduled_email = FALSE
		 WHERE id = $1 AND status = 'published' AND newsletter_sent_at IS NULL
		 RETURNING id`,
		[id]
	);
	if (claim.rows.length === 0) {
		const existing = await pool.query('SELECT status, newsletter_sent_at FROM news WHERE id = $1', [id]);
		if (existing.rows.length === 0) throw new NewsletterError('News article not found', 404);
		if (existing.rows[0].newsletter_sent_at) throw new NewsletterError('This article was already sent as a newsletter', 409);
		throw new NewsletterError('Only published articles can be sent');
	}

	let recipients;
	let article;
	try {
		article = await withWorkingThumbnail(await new NewsStore(pool).show(id));
		recipients = await getRecipients(pool);
	} catch (error) {
		// Release the claim so it can be sent again
		await pool.query('UPDATE news SET newsletter_sent_at = NULL WHERE id = $1', [id]).catch(() => {});
		throw error;
	}

	const done = (async () => {
		let sent = 0;
		const failures = [];
		for (const recipient of recipients) {
			try {
				const { subject, html, text, headers } = buildEmail(req, article, recipient);
				await sendMail({ to: recipient.email, subject, html, text, headers });
				sent++;
			} catch (error) {
				failures.push(recipient.email);
				console.error(`Newsletter ${id} failed for ${recipient.email}:`, error.message);
			}
			await new Promise((r) => setTimeout(r, SEND_DELAY_MS));
		}
		// If nothing went out (e.g. SES still in sandbox), allow a retry
		await pool.query(
			sent > 0
				? 'UPDATE news SET newsletter_recipient_count = $1 WHERE id = $2'
				: 'UPDATE news SET newsletter_sent_at = NULL, newsletter_recipient_count = $1 WHERE id = $2',
			[sent, id]
		);
		console.log(`Newsletter ${id} finished: ${sent} sent, ${failures.length} failed`);
		return sent;
	})().catch((error) => {
		console.error(`Newsletter ${id} send error:`, error);
		return 0;
	});

	return { recipient_count: recipients.length, done };
};

/**
 * Email the article to every subscribed member. Runs in the background;
 * an article can only ever be sent once.
 * POST /admin/news/:id/newsletter/send
 */
const sendToAll = async (req, res) => {
	try {
		const { recipient_count } = await startNewsletter(req.app.locals.pool, parseInt(req.params.id), req);
		return res.status(202).json({ message: `Sending to ${recipient_count} subscribers`, recipient_count });
	} catch (error) {
		if (error instanceof NewsletterError) return res.status(error.status).json({ error: error.message });
		console.error('Newsletter send error:', error);
		return res.status(500).json({ error: 'Failed to send newsletter' });
	}
};

// ========================
// PUBLIC HANDLERS
// ========================

const unsubscribePage = (heading, message, action = '') => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(heading)} · Jing Wu Foundation</title></head>
<body style="margin:0;padding:48px 16px;background:#f2e9df;font-family:Georgia,serif;color:#261b10;text-align:center;">
<div style="max-width:460px;margin:0 auto;background:#fff;border-radius:10px;padding:36px 28px;">
<h1 style="font-weight:normal;font-size:26px;margin:0 0 12px;">${escapeHtml(heading)}</h1>
<p style="font-size:16px;line-height:1.6;color:#3d3229;margin:0 0 20px;">${message}</p>
${action}<a href="${frontendUrl()}" style="color:#735231;">Return to jingwupai.org</a>
</div></body></html>`;

/**
 * GET only shows a confirm button, because link scanners (e.g. Outlook
 * Safe Links) open every link in an email. POST unsubscribes; it serves
 * both that button and the one-click unsubscribe mail clients use.
 * GET|POST /newsletter/unsubscribe?u=<userId>&t=<token>   (members)
 *          /newsletter/unsubscribe?e=<email>&t=<token>    (shop buyers)
 */
const unsubscribe = async (req, res) => {
	if (req.query.test) {
		return res
			.status(200)
			.type('html')
			.send(
				unsubscribePage(
					'This was a test email',
					"In the real newsletter, this link lets each member unsubscribe. Nobody's subscription was changed."
				)
			);
	}

	const userId = parseInt(req.query.u) || null;
	const buyerEmail = !userId && typeof req.query.e === 'string' ? req.query.e.toLowerCase() : null;
	const subject = userId ? String(userId) : buyerEmail && `email:${buyerEmail}`;
	if (!isValidToken(subject, req.query.t)) {
		return res
			.status(400)
			.type('html')
			.send(
				unsubscribePage(
					'Link not valid',
					'This unsubscribe link is incomplete or has expired. Please contact admin@jingwupai.org and we will remove you.'
				)
			);
	}
	if (req.method === 'GET') {
		return res
			.status(200)
			.type('html')
			.send(
				unsubscribePage(
					'Unsubscribe from news emails?',
					userId
						? "You'll stop receiving news emails from the Jing Wu Foundation. Your account and courses are unaffected."
						: "You'll stop receiving news emails from the Jing Wu Foundation.",
					`<form method="post" style="margin:0 0 20px;"><button type="submit" style="padding:12px 26px;border:0;border-radius:6px;background:#735231;color:#fff;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;font-weight:600;cursor:pointer;">Unsubscribe</button></form>`
				)
			);
	}

	try {
		const pool = req.app.locals.pool;
		if (userId) {
			await pool.query(
				`UPDATE users SET newsletter_unsubscribed_at = COALESCE(newsletter_unsubscribed_at, CURRENT_TIMESTAMP)
				 WHERE id = $1`,
				[userId]
			);
		} else {
			for (const table of ['stripe_orders', 'paypal_orders']) {
				await pool.query(
					`UPDATE ${table} SET newsletter_opt_in = false
					 WHERE newsletter_opt_in AND LOWER(buyer_email) = $1`,
					[buyerEmail]
				);
			}
			await pool.query(
				`UPDATE newsletter_subscribers SET unsubscribed_at = CURRENT_TIMESTAMP
				 WHERE email = $1 AND unsubscribed_at IS NULL`,
				[buyerEmail]
			);
		}
		return res
			.status(200)
			.type('html')
			.send(
				unsubscribePage(
					"You've been unsubscribed",
					userId
						? 'You will no longer receive news emails from the Jing Wu Foundation. Your account and courses are unaffected.'
						: 'You will no longer receive news emails from the Jing Wu Foundation.'
				)
			);
	} catch (error) {
		console.error('Newsletter unsubscribe error:', error);
		return res.status(500).type('html').send(unsubscribePage('Something went wrong', 'Please try again later.'));
	}
};

// SQL for giftKey() (utilis/newsletterGift.js): the address with +tags and
// Gmail dots folded away, so variant spellings count as one inbox
const giftKeySql = (col) => `(CASE WHEN split_part(LOWER(${col}), '@', 2) IN ('gmail.com', 'googlemail.com')
	THEN replace(split_part(split_part(LOWER(${col}), '@', 1), '+', 1), '.', '') || '@gmail.com'
	ELSE split_part(split_part(LOWER(${col}), '@', 1), '+', 1) || '@' || split_part(LOWER(${col}), '@', 2)
END)`;

// A platform account for this inbox, however the address is written, so a
// member can't get a gift with a variant address
const findMember = async (pool, email) => {
	const res = await pool.query(
		`SELECT id, email FROM users
		 WHERE ${giftKeySql('email')} = $1
		 ORDER BY (LOWER(email) = $2) DESC, id
		 LIMIT 1`,
		[giftKey(email), email]
	);
	return res.rows[0];
};

/**
 * The welcome without a gift code (members, or when no gift applies). Sent
 * once per inbox, whichever spelling is used, so repeat sign-ups can't be
 * used to flood someone's inbox. A course `launch` code rides along; if the
 * welcome already went out before, the code is sent on its own instead.
 */
const sendPlainWelcome = async (req, pool, email, recipient, isMember, launch = null) => {
	const first = await pool.query(
		`UPDATE newsletter_subscribers SET welcomed_at = CURRENT_TIMESTAMP
		 WHERE email = $1 AND welcomed_at IS NULL
		   AND NOT EXISTS (
		     SELECT 1 FROM newsletter_subscribers
		     WHERE welcomed_at IS NOT NULL AND ${giftKeySql('email')} = $2)
		 RETURNING id`,
		[email, giftKey(email)]
	);
	const welcome = first.rows.length > 0;
	if ((!welcome && !launch) || !isConfigured()) {
		if (launch) await releaseLaunchCode(pool, launch.courseId, giftKey(email));
		return;
	}
	const { subject, html, text } = renderWelcomeEmail({
		code: null,
		isMember,
		launch,
		alreadySubscribed: !welcome,
		unsubscribeUrl: unsubscribeLink(req, recipient),
	});
	await sendMail({ to: recipient.email, subject, html, text }).catch(async (mailError) => {
		console.error('Newsletter welcome failed:', mailError.message);
		if (launch) await releaseLaunchCode(pool, launch.courseId, giftKey(email));
	});
};

/**
 * Pick the gift code to email for this sign-up, creating one if allowed.
 * No gift when: the offer is off or used up, the address is a throwaway
 * inbox, or this IP already had GIFTS_PER_IP codes in the last 30 days.
 * Returns { id, code, buyer_email } or null.
 */
const giftForSignup = async (req, pool, email) => {
	const offer = await getGiftOffer(pool);
	if (!offer.active || isDisposableEmail(email)) return null;

	const key = giftKey(email);
	const existing = await pool.query('SELECT id FROM newsletter_gifts WHERE gift_key = $1', [key]);
	if (!existing.rows.length) {
		const ipHash = hashIp(clientIp(req));
		const recent = await pool.query(
			`SELECT COUNT(*)::int AS n FROM newsletter_gifts
			 WHERE ip_hash = $1 AND created_at > NOW() - make_interval(days => $2)`,
			[ipHash, GIFT_IP_WINDOW_DAYS]
		);
		if (recent.rows[0].n >= GIFTS_PER_IP) {
			console.warn('Newsletter gift withheld: per-IP limit reached');
			return null;
		}
		await pool.query(
			`INSERT INTO newsletter_gifts (code, gift_key, buyer_email, ip_hash) VALUES ($1, $2, $3, $4)
			 ON CONFLICT (gift_key) DO NOTHING`,
			[generateGiftCode(), key, email, ipHash]
		);
	}

	// Send the code unless it was claimed or just sent. Signing up again later
	// resends the same code to the first address, so a lost email can be
	// recovered without issuing a second gift.
	const gift = await pool.query(
		`UPDATE newsletter_gifts SET code_sent_at = CURRENT_TIMESTAMP
		 WHERE gift_key = $1 AND redeemed_at IS NULL
		   AND (code_sent_at IS NULL OR code_sent_at < NOW() - INTERVAL '10 minutes')
		 RETURNING id, code, buyer_email`,
		[key]
	);
	return gift.rows[0] || null;
};

/**
 * Website sign-up (homepage and footer forms). Subscribes the address and,
 * while the offer is on, emails a welcome with a single-use free-ebook code
 * (one per inbox ever). Community members (platform accounts) are
 * subscribed but get no gift. The reply is the same in every case, so the
 * form can't be used to find out who is a member or already signed up.
 * POST /newsletter/subscribe  { email, source?, website? (honeypot) }
 */
const subscribe = async (req, res) => {
	const ok = () =>
		res.status(200).json({ message: 'Thank you for subscribing. Check your inbox for your welcome email.' });

	// Bots fill every field; people never see this one
	if (req.body?.website) return ok();

	const { value: email, error } = emailSchema.required().validate(req.body?.email);
	if (error) return res.status(400).json({ error: 'Enter a valid email address' });
	const source = String(req.body?.source || 'website').slice(0, 32);

	const pool = req.app.locals.pool;
	try {
		// A member who signs up again wants the emails back
		await pool.query(
			`UPDATE users SET newsletter_unsubscribed_at = NULL WHERE LOWER(email) = $1`,
			[email]
		);
		await pool.query(
			`INSERT INTO newsletter_subscribers (email, source) VALUES ($1, $2)
			 ON CONFLICT (email) DO UPDATE SET unsubscribed_at = NULL`,
			[email, source]
		);

		// Signed up from a course page: that course's launch code, if it has one
		const launch = await claimLaunchCode(pool, source, giftKey(email));

		// Community members don't get the free ebook
		const member = await findMember(pool, email);
		if (member) {
			await sendPlainWelcome(req, pool, email, { id: member.id, email: member.email }, true, launch);
			return ok();
		}

		// Never both a discount and the free ebook (the admin switches already
		// prevent it; this is the backstop)
		const gift = launch ? null : await giftForSignup(req, pool, email);
		if (!gift) {
			await sendPlainWelcome(req, pool, email, { id: null, email }, false, launch);
			return ok();
		}

		if (!isConfigured()) {
			if (launch) await releaseLaunchCode(pool, launch.courseId, giftKey(email));
			await pool.query('UPDATE newsletter_gifts SET code_sent_at = NULL WHERE id = $1', [gift.id]);
			console.error('Newsletter subscribe: email is not configured, welcome not sent');
			return ok();
		}
		const recipient = { id: null, email: gift.buyer_email };
		const unsubscribeUrl = unsubscribeLink(req, recipient);
		const { subject, html, text } = renderWelcomeEmail({ code: gift.code, launch, unsubscribeUrl });
		try {
			await sendMail({
				to: gift.buyer_email,
				subject,
				html,
				text,
				headers: {
					'List-Unsubscribe': `<${unsubscribeUrl}>`,
					'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
				},
			});
		} catch (mailError) {
			// Let a later sign-up attempt send it again
			await pool.query('UPDATE newsletter_gifts SET code_sent_at = NULL WHERE id = $1', [gift.id]);
			if (launch) await releaseLaunchCode(pool, launch.courseId, giftKey(email));
			console.error('Newsletter welcome email failed:', mailError.message);
			return res.status(502).json({ error: "You're subscribed, but we couldn't send your welcome email. Please try again shortly." });
		}
		// The gift email is their welcome; don't send a second, plain one later
		await pool.query(
			'UPDATE newsletter_subscribers SET welcomed_at = CURRENT_TIMESTAMP WHERE email = $1 AND welcomed_at IS NULL',
			[email]
		);
		console.log(`Newsletter sign-up (${source}), welcome and gift code sent${launch ? ' with launch code' : ''}`);
		return ok();
	} catch (err) {
		console.error('Newsletter subscribe error:', err);
		return res.status(500).json({ error: 'Something went wrong. Please try again.' });
	}
};

/**
 * Whether the free-ebook offer is running, for the sign-up forms' wording
 * GET /newsletter/offer
 */
const offerStatus = async (req, res) => {
	try {
		const offer = await getGiftOffer(req.app.locals.pool);
		res.set('Cache-Control', 'no-store');
		res.json({ active: offer.active });
	} catch (error) {
		console.error('Newsletter offer status error:', error);
		res.json({ active: false });
	}
};

/**
 * Admin: the free-ebook switch, limit and counts
 * GET /admin/newsletter/gift
 * PUT /admin/newsletter/gift  { enabled?, limit? }
 */
const giftSettings = async (req, res) => {
	const pool = req.app.locals.pool;
	try {
		if (req.method === 'PUT') {
			const { enabled, limit } = req.body || {};
			if (enabled !== undefined && typeof enabled !== 'boolean') {
				return res.status(400).json({ error: 'enabled must be true or false' });
			}
			if (limit !== undefined && !(Number.isInteger(limit) && limit >= 0 && limit <= 100000)) {
				return res.status(400).json({ error: 'The limit must be a whole number, 0 or more' });
			}
			const save = (key, value) =>
				pool.query(
					`INSERT INTO system_settings (setting_key, setting_value, updated_at)
					 VALUES ($1, $2, CURRENT_TIMESTAMP)
					 ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = CURRENT_TIMESTAMP`,
					[key, String(value)]
				);
			// New subscribers get either the ebook or a course discount, never both
			if (enabled === true && (await anyNewsletterLaunchCode(pool))) {
				return res.status(409).json({
					error:
						'A course launch code is set to go to newsletter sign-ups. Turn that off in Coupon Management first: new subscribers get either the ebook or a discount, never both.',
				});
			}
			if (enabled !== undefined) await save('newsletter_gift_enabled', enabled);
			if (limit !== undefined) await save('newsletter_gift_limit', limit);
		}
		res.json(await getGiftOffer(pool));
	} catch (error) {
		console.error('Newsletter gift settings error:', error);
		res.status(500).json({ error: 'Failed to load the free-ebook settings' });
	}
};

/**
 * Admin: website sign-ups that aren't community members (members are listed
 * as students already), with their gift status. Codes are not exposed.
 * GET /admin/newsletter/subscribers
 */
const listSubscribers = async (req, res) => {
	try {
		const result = await req.app.locals.pool.query(
			`SELECT s.id, s.email, s.source, s.created_at, s.unsubscribed_at,
			        g.code_sent_at AS gift_sent_at, g.redeemed_at AS gift_claimed_at,
			        r.title AS gift_title
			 FROM newsletter_subscribers s
			 LEFT JOIN newsletter_gifts g ON g.gift_key = ${giftKeySql('s.email')}
			 LEFT JOIN resources r ON r.id = g.resource_id
			 WHERE NOT EXISTS (
			   SELECT 1 FROM users u WHERE ${giftKeySql('u.email')} = ${giftKeySql('s.email')})
			 ORDER BY s.created_at DESC`
		);
		res.json(result.rows);
	} catch (error) {
		console.error('Newsletter subscriber list error:', error);
		res.status(500).json({ error: 'Failed to load newsletter subscribers' });
	}
};

/**
 * Admin: which free ebooks are chosen most, and who chose each. A claimer
 * counts as a member only if a platform account with the same inbox (+tags
 * and Gmail dots ignored) existed when they claimed; someone who joined
 * afterwards still counts as a newsletter stranger, flagged joined_later.
 * GET /admin/newsletter/gift/claims
 */
const giftClaims = async (req, res) => {
	try {
		const result = await req.app.locals.pool.query(
			`SELECT g.resource_id, r.title, g.buyer_email AS email, g.redeemed_at AS claimed_at,
			        g.emailed_at, g.email_error,
			        u.username AS member_username, u.created_at AS member_since,
			        s.unsubscribed_at
			 FROM newsletter_gifts g
			 LEFT JOIN resources r ON r.id = g.resource_id
			 LEFT JOIN LATERAL (
			   SELECT username, created_at FROM users
			   WHERE ${giftKeySql('email')} = g.gift_key
			   ORDER BY created_at LIMIT 1
			 ) u ON TRUE
			 LEFT JOIN newsletter_subscribers s ON ${giftKeySql('s.email')} = g.gift_key
			 WHERE g.redeemed_at IS NOT NULL
			 ORDER BY g.redeemed_at DESC`
		);
		const books = new Map();
		for (const row of result.rows) {
			const key = row.resource_id ?? 'deleted';
			if (!books.has(key)) {
				books.set(key, {
					resource_id: row.resource_id,
					title: row.title || 'A deleted ebook',
					count: 0,
					claims: [],
				});
			}
			const book = books.get(key);
			book.count += 1;
			book.claims.push({
				email: row.email,
				claimed_at: row.claimed_at,
				// A member when they claimed it
				member: Boolean(row.member_since && row.member_since <= row.claimed_at),
				// A stranger then, who has since made an account
				joined_later: Boolean(row.member_since && row.member_since > row.claimed_at),
				member_username: row.member_username,
				member_since: row.member_since,
				unsubscribed: Boolean(row.unsubscribed_at),
				book_emailed: Boolean(row.emailed_at),
				email_error: row.email_error,
			});
		}
		res.json([...books.values()].sort((a, b) => b.count - a.count || a.title.localeCompare(b.title)));
	} catch (error) {
		console.error('Gift claims error:', error);
		res.status(500).json({ error: 'Failed to load the free-ebook claims' });
	}
};

const newsletter_route = (app) => {
	app.post('/newsletter/subscribe', rateLimit({ windowMs: 15 * 60 * 1000, max: 5 }), subscribe);
	app.get('/newsletter/offer', offerStatus);
	app.get('/admin/newsletter/gift', authenticationToken, requireAdmin, giftSettings);
	app.get('/admin/newsletter/gift/claims', authenticationToken, requireAdmin, giftClaims);
	app.get('/admin/newsletter/subscribers', authenticationToken, requireAdmin, listSubscribers);
	app.put('/admin/newsletter/gift', authenticationToken, requireAdmin, giftSettings);
	// Signed in: the member's own newsletter setting (Settings page)
	app.get('/newsletter/me', authenticationToken, async (req, res) => {
		try {
			const r = await req.app.locals.pool.query('SELECT newsletter_unsubscribed_at FROM users WHERE id = $1', [req.user.id]);
			return res.json({ subscribed: !r.rows[0]?.newsletter_unsubscribed_at });
		} catch (err) {
			console.error('Newsletter setting:', err.message);
			return res.status(500).json({ error: 'Could not load your newsletter setting' });
		}
	});
	app.put('/newsletter/me', authenticationToken, async (req, res) => {
		const subscribed = req.body?.subscribed === true;
		const pool = req.app.locals.pool;
		try {
			const r = await pool.query(
				`UPDATE users SET newsletter_unsubscribed_at = ${subscribed ? 'NULL' : 'COALESCE(newsletter_unsubscribed_at, CURRENT_TIMESTAMP)'}
				 WHERE id = $1 RETURNING email`,
				[req.user.id]
			);
			// The same address may also be on the sign-up list
			if (!subscribed && r.rows[0]) {
				await pool.query(
					'UPDATE newsletter_subscribers SET unsubscribed_at = CURRENT_TIMESTAMP WHERE LOWER(email) = LOWER($1) AND unsubscribed_at IS NULL',
					[r.rows[0].email]
				);
			}
			return res.json({ subscribed });
		} catch (err) {
			console.error('Newsletter setting:', err.message);
			return res.status(500).json({ error: 'Could not change your newsletter setting' });
		}
	});
	app.get('/newsletter/unsubscribe', unsubscribe);
	app.post('/newsletter/unsubscribe', unsubscribe);

	app.get('/admin/newsletter/audience', authenticationToken, requireAdmin, audience);
	app.get('/admin/news/:id/newsletter/preview', authenticationToken, requireAdmin, preview);
	app.post('/admin/news/:id/newsletter/test', authenticationToken, requireAdmin, sendTest);
	app.post('/admin/news/:id/newsletter/send', authenticationToken, requireAdmin, sendToAll);
};

module.exports = newsletter_route;
module.exports.startNewsletter = startNewsletter;
module.exports.NewsletterError = NewsletterError;
