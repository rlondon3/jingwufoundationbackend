// handlers/shopPurchases.js
require('dotenv').config();
const Joi = require('joi');
const { ShopPurchaseStore } = require('../models/shopPurchase');
const { ResourceStore } = require('../models/resource');
const { authenticationToken, requireAdmin } = require('../middleware/auth');
const { sendMail } = require('../utilis/mailer');
const { generateResourcePdf, pdfFileName } = require('../utilis/resourcePdf');
const { escapeHtml, COLORS, FONT, SANS, LOGO_URL } = require('../utilis/newsletterTemplate');
const { normalizeGiftCode, maskEmail, getGiftOffer } = require('../utilis/newsletterGift');
const { rateLimit } = require('../utilis/rateLimit');
const { getPayPalOrder } = require('../utilis/paypalApi');
const { getStripe } = require('../utilis/stripeCoupons');

/**
 * Orders from before checkout asked for an email (or where none was typed)
 * have none saved, but Stripe and PayPal kept the buyer's. Look those up once
 * and save them, so every buyer can be reached. A few at a time.
 */
const MAX_LOOKUPS = 25;
const fillMissingEmails = async (store, purchases) => {
	const missing = purchases.filter((p) => !p.buyer_email && (p.provider === 'stripe' || p.provider === 'paypal'));
	for (const p of missing.slice(0, MAX_LOOKUPS)) {
		try {
			let email = null;
			if (p.provider === 'stripe') {
				const session = await getStripe().checkout.sessions.retrieve(p.order_ref);
				email = session?.customer_details?.email || null;
			} else {
				const order = await getPayPalOrder(p.order_ref);
				email = order?.payer?.email_address || null;
			}
			const { value, error } = emailSchema.validate(email || '');
			if (email && !error) {
				await store.setMissingEmail(p.provider, p.id, value);
				p.buyer_email = value;
			}
		} catch (error) {
			console.error(`Email lookup failed for ${p.provider} order ${p.id}:`, error.message);
		}
	}
};

/**
 * Shop purchase delivery - email the buyer a PDF copy of what they bought
 */

// SES caps a message at 40MB after base64 encoding
const MAX_ATTACHMENT_BYTES = 28 * 1024 * 1024;

const emailSchema = Joi.string().trim().lowercase().email().max(255);

// Paid resources get a purchase thank-you; free ones are just shared
const renderResourceEmail = (resource) => {
	const title = escapeHtml(resource.title);
	const isPaid = Number(resource.price) > 0;
	const heading = isPaid ? 'Thank you for your purchase' : `Here's your copy of ${resource.title}`;
	const intro = isPaid
		? `Your copy of <strong>${title}</strong> is attached to this email as a PDF.`
		: `We've attached <strong>${title}</strong> to this email as a PDF. Enjoy the read.`;
	const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Your copy of ${title}</title>
</head>
<body style="margin:0;padding:0;background:${COLORS.page};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${COLORS.page};">
<tr><td align="center" style="padding:32px 12px;">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:${COLORS.card};border-radius:10px;overflow:hidden;">
    <tr><td align="center" style="background:${COLORS.header};padding:22px 24px;">
      <img src="${LOGO_URL}" width="56" height="56" alt="Jing Wu Foundation" style="display:block;border:0;margin:0 auto 8px;">
      <div style="font-family:${FONT};font-size:20px;letter-spacing:.04em;color:#ffffff;">Jing Wu Foundation</div>
    </td></tr>
    <tr><td style="padding:36px 40px;">
      <h1 style="margin:0 0 18px;font-family:${FONT};font-size:26px;line-height:1.3;font-weight:normal;color:${COLORS.heading};">${escapeHtml(heading)}</h1>
      <p style="margin:0 0 18px;font-family:${FONT};font-size:17px;line-height:1.65;color:${COLORS.text};">${intro}</p>
      <p style="margin:0;font-family:${FONT};font-size:17px;line-height:1.65;color:${COLORS.text};">If you have any trouble opening it, just reply to this email and we'll help.</p>
    </td></tr>
  </table>
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">
    <tr><td align="center" style="padding:22px 24px;font-family:${SANS};font-size:12px;color:${COLORS.muted};">
      <a href="https://jingwupai.org" style="color:${COLORS.muted};text-decoration:underline;">jingwupai.org</a>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;

	const text = [
		heading,
		'',
		isPaid
			? `Your copy of ${resource.title} is attached to this email as a PDF.`
			: `We've attached ${resource.title} to this email as a PDF. Enjoy the read.`,
		'',
		"If you have any trouble opening it, just reply to this email and we'll help.",
		'',
		'Jing Wu Foundation — https://jingwupai.org',
	].join('\n');

	return { subject: `Your copy of ${resource.title}`, html, text };
};

/**
 * Render a resource as a PDF and email it to one address
 */
const emailResourceCopy = async (pool, resourceId, to) => {
	const resource = await new ResourceStore(pool).show(resourceId);
	if (!resource) throw new Error(`Resource ${resourceId} not found`);

	const pdf = await generateResourcePdf(resource);
	if (pdf.length > MAX_ATTACHMENT_BYTES) {
		throw new Error(`PDF is ${(pdf.length / 1024 / 1024).toFixed(1)}MB, too large to email`);
	}

	const { subject, html, text } = renderResourceEmail(resource);
	await sendMail({
		to,
		subject,
		html,
		text,
		attachments: [
			{ filename: pdfFileName(resource), content: pdf, contentType: 'application/pdf' },
		],
	});
};

/**
 * Email an order's copy, recording success or the error on the order row
 * so the admin dashboard shows what happened.
 */
const emailPurchase = async (pool, provider, order, to) => {
	const store = new ShopPurchaseStore(pool);
	try {
		await emailResourceCopy(pool, order.resource_id, to);
		await store.recordEmailSent(provider, order.id, to);
		console.log(`Shop copy of resource ${order.resource_id} emailed (${provider} order ${order.id})`);
	} catch (error) {
		console.error(`Shop email failed (${provider} order ${order.id}):`, error.message);
		await store.recordEmailFailed(provider, order.id, error.message);
		throw error;
	}
};

/**
 * Called when a shop payment completes. Emails the copy in the background
 * so the webhook / capture response isn't held up by PDF rendering.
 */
const deliverShopPurchase = async (pool, provider, orderRef) => {
	const order = await new ShopPurchaseStore(pool).claimAutoEmail(provider, orderRef);
	if (!order) return;
	emailPurchase(pool, provider, order, order.buyer_email).catch(() => {});
};

// ========================
// ADMIN HANDLERS
// ========================

/**
 * GET /admin/shop-purchases
 */
const index = async (req, res) => {
	try {
		const store = new ShopPurchaseStore(req.app.locals.pool);
		const purchases = await store.list();
		await fillMissingEmails(store, purchases);
		res.json(purchases);
	} catch (error) {
		console.error('Error listing shop purchases:', error);
		res.status(500).json({ error: 'Failed to load shop purchases' });
	}
};

/**
 * Resend the PDF, optionally to a corrected address
 * POST /admin/shop-purchases/:provider/:id/send  { email? }
 */
const resend = async (req, res) => {
	const { provider } = req.params;
	if (!['stripe', 'paypal', 'gift'].includes(provider)) {
		return res.status(400).json({ error: 'Unknown provider' });
	}
	try {
		const pool = req.app.locals.pool;
		const order = await new ShopPurchaseStore(pool).findById(provider, parseInt(req.params.id));
		if (!order || !order.resource_id) {
			return res.status(404).json({ error: 'Shop purchase not found' });
		}

		const { value: to, error } = emailSchema
			.required()
			.validate(req.body?.email || order.buyer_email);
		if (error) {
			return res.status(400).json({ error: 'Enter a valid email address' });
		}

		await emailPurchase(pool, provider, order, to);
		res.json({ success: true, email: to });
	} catch (error) {
		res.status(500).json({ error: `Email failed: ${error.message}` });
	}
};

/**
 * Send any resource's PDF to any address, without an order
 * POST /admin/shop-purchases/send  { resource_id, email }
 */
const sendCopy = async (req, res) => {
	const { value, error } = Joi.object({
		resource_id: Joi.number().integer().positive().required(),
		email: emailSchema.required(),
	}).validate(req.body || {});
	if (error) {
		return res.status(400).json({ error: 'Choose a resource and enter a valid email address' });
	}
	try {
		await emailResourceCopy(req.app.locals.pool, value.resource_id, value.email);
		console.log(`Admin emailed resource ${value.resource_id} copy`);
		res.json({ success: true, email: value.email });
	} catch (error) {
		console.error('Admin resource email failed:', error.message);
		res.status(500).json({ error: `Email failed: ${error.message}` });
	}
};

// ========================
// PUBLIC: NEWSLETTER GIFT CODES
// ========================

// Same rule as the shop page: published and for sale
const isEbook = (resource) => resource && resource.is_published && Number(resource.price) > 0;

const giftCodeError = async (pool, code) => {
	const found = code
		? await pool.query('SELECT redeemed_at FROM newsletter_gifts WHERE code = $1', [code])
		: { rows: [] };
	return found.rows[0]
		? { status: 409, error: 'This gift code has already been used.' }
		: { status: 404, error: "We couldn't find that gift code. Check it against your welcome email." };
};

/**
 * Check a code before choosing a book; says where the book will be sent
 * GET /shop/gift/:code
 */
const checkGift = async (req, res) => {
	try {
		const pool = req.app.locals.pool;
		const code = normalizeGiftCode(req.params.code);
		const gift = code
			? await pool.query(
					'SELECT buyer_email FROM newsletter_gifts WHERE code = $1 AND redeemed_at IS NULL',
					[code]
			  )
			: { rows: [] };
		if (!gift.rows[0]) {
			const { status, error } = await giftCodeError(pool, code);
			return res.status(status).json({ error });
		}
		if (!(await getGiftOffer(pool)).active) {
			return res.status(410).json({ error: 'Sorry, the free ebook offer has ended.' });
		}
		res.json({ code, email: maskEmail(gift.rows[0].buyer_email) });
	} catch (error) {
		console.error('Gift code check failed:', error);
		res.status(500).json({ error: 'Something went wrong. Please try again.' });
	}
};

/**
 * Claim one free ebook with a gift code. The code is used up by the claim
 * and the PDF goes to the address that signed up. If the email fails the
 * code is released, so it can be tried again.
 * POST /shop/redeem-gift  { code, resource_id }
 */
const redeemGift = async (req, res) => {
	const pool = req.app.locals.pool;
	const code = normalizeGiftCode(req.body?.code);
	const resourceId = parseInt(req.body?.resource_id);
	if (!code) return res.status(400).json({ error: 'Enter your gift code, e.g. JWF-XXXX-XXXX-XXXX.' });

	try {
		const resource = resourceId ? await new ResourceStore(pool).show(resourceId) : null;
		if (!isEbook(resource)) return res.status(404).json({ error: 'That publication is not available.' });

		// Claims run one at a time, so the switch and the total limit hold
		// even when two people claim at the same moment, and a code can't be
		// used twice
		const client = await pool.connect();
		let gift;
		let refusal = null;
		try {
			await client.query('BEGIN');
			await client.query("SELECT pg_advisory_xact_lock(hashtext('newsletter_gift_claim'))");
			const offer = await getGiftOffer(client);
			if (!offer.active) {
				refusal = { status: 410, error: 'Sorry, the free ebook offer has ended.' };
			} else {
				const claim = await client.query(
					`UPDATE newsletter_gifts
					 SET redeemed_at = NOW(), resource_id = $2, emailed_at = NULL, email_error = NULL
					 WHERE code = $1 AND redeemed_at IS NULL
					 RETURNING id, resource_id, buyer_email`,
					[code, resource.id]
				);
				gift = claim.rows[0];
			}
			await client.query('COMMIT');
		} catch (txError) {
			await client.query('ROLLBACK').catch(() => {});
			throw txError;
		} finally {
			client.release();
		}
		if (refusal) return res.status(refusal.status).json({ error: refusal.error });
		if (!gift) {
			const { status, error } = await giftCodeError(pool, code);
			return res.status(status).json({ error });
		}

		try {
			await emailPurchase(pool, 'gift', gift, gift.buyer_email);
		} catch (mailError) {
			await pool.query(
				'UPDATE newsletter_gifts SET redeemed_at = NULL, resource_id = NULL WHERE id = $1',
				[gift.id]
			);
			return res.status(502).json({
				error: "We couldn't email your book just now, so your code is still unused. Please try again in a few minutes.",
			});
		}
		console.log(`Gift code redeemed for resource ${resource.id}`);
		res.json({ success: true, email: maskEmail(gift.buyer_email), title: resource.title });
	} catch (error) {
		console.error('Gift redemption failed:', error);
		res.status(500).json({ error: 'Something went wrong. Please try again.' });
	}
};

const shop_purchases_route = (app) => {
	const giftLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 15 });
	app.get('/shop/gift/:code', giftLimit, checkGift);
	app.post('/shop/redeem-gift', giftLimit, redeemGift);

	app.get('/admin/shop-purchases', authenticationToken, requireAdmin, index);
	app.post('/admin/shop-purchases/send', authenticationToken, requireAdmin, sendCopy);
	app.post('/admin/shop-purchases/:provider/:id/send', authenticationToken, requireAdmin, resend);
};

module.exports = shop_purchases_route;
module.exports.deliverShopPurchase = deliverShopPurchase;
module.exports.emailSchema = emailSchema;
module.exports.renderResourceEmail = renderResourceEmail;
module.exports.fillMissingEmails = fillMissingEmails;
