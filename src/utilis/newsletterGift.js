// utilis/newsletterGift.js
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { escapeHtml, COLORS, FONT, SANS, LOGO_URL } = require('./newsletterTemplate');

/**
 * Newsletter sign-up gift: a single-use code for one free ebook, sent in
 * the welcome email.
 */

const SITE_URL = () => (process.env.FRONTEND_URL || 'https://www.jingwupai.org').replace(/\/$/, '');

// No 0/O/1/I/L, so a code read off a phone is hard to mistype
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** e.g. JWF-7KQ4-M9TX-2HRB (about 60 bits) */
const generateGiftCode = () => {
	const bytes = crypto.randomBytes(12);
	const chars = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
	return `JWF-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
};

/** Accept codes typed in lowercase, with spaces, or without dashes */
const normalizeGiftCode = (input) => {
	const raw = String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
	const body = raw.startsWith('JWF') ? raw.slice(3) : raw;
	if (body.length !== 12) return null;
	return `JWF-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
};

/**
 * One gift per inbox: drop +tags everywhere, and dots for Gmail, which
 * ignores them. Only used to decide who already had a gift.
 */
const giftKey = (email) => {
	const [local, domain] = String(email).toLowerCase().split('@');
	let name = local.split('+')[0];
	const gmail = domain === 'gmail.com' || domain === 'googlemail.com';
	if (gmail) name = name.replace(/\./g, '');
	return `${name}@${gmail ? 'gmail.com' : domain}`;
};

// Throwaway-inbox providers, from github.com/disposable-email-domains/
// disposable-email-domains (disposable_email_blocklist.conf). Refresh by
// downloading that file over src/data/disposable_email_domains.txt.
const DISPOSABLE_DOMAINS = new Set(
	fs
		.readFileSync(path.join(__dirname, '../data/disposable_email_domains.txt'), 'utf8')
		.split('\n')
		.map((d) => d.trim().toLowerCase())
		.filter(Boolean)
);

/** True for mailinator.com and the like, including their subdomains */
const isDisposableEmail = (email) => {
	const parts = String(email).toLowerCase().split('@')[1]?.split('.') || [];
	for (let i = 0; i < parts.length - 1; i++) {
		if (DISPOSABLE_DOMAINS.has(parts.slice(i).join('.'))) return true;
	}
	return false;
};

/** One-way hash of an IP: can be compared, never read back */
const hashIp = (ip) =>
	crypto
		.createHmac('sha256', process.env.TOKEN_SECRET)
		.update(`newsletter-ip:${ip}`)
		.digest('hex');

// At most this many gift codes per IP in GIFT_IP_WINDOW_DAYS
const GIFTS_PER_IP = 1;
const GIFT_IP_WINDOW_DAYS = 30;

/**
 * The admin switch and limit (system_settings), and where things stand.
 * active: new codes are sent and existing codes can be claimed.
 */
const getGiftOffer = async (db) => {
	const res = await db.query(
		`SELECT
		   (SELECT setting_value FROM system_settings WHERE setting_key = 'newsletter_gift_enabled') AS enabled,
		   (SELECT setting_value FROM system_settings WHERE setting_key = 'newsletter_gift_limit') AS "limit",
		   (SELECT COUNT(*) FROM newsletter_gifts WHERE redeemed_at IS NOT NULL)::int AS given,
		   (SELECT COUNT(*) FROM newsletter_gifts WHERE redeemed_at IS NULL AND code_sent_at IS NOT NULL)::int AS outstanding`
	);
	const row = res.rows[0];
	const enabled = row.enabled === 'true';
	const limit = Math.max(0, parseInt(row.limit, 10) || 0);
	return {
		enabled,
		limit,
		given: row.given,
		outstanding: row.outstanding,
		active: enabled && row.given < limit,
	};
};

/** j•••@gmail.com, for telling someone where their book went */
const maskEmail = (email) => {
	const [local, domain] = String(email).split('@');
	return `${local.slice(0, 1)}•••@${domain}`;
};

const claimUrl = (code) => `${SITE_URL()}/publications?gift=${encodeURIComponent(code)}`;

const courseUrl = (courseId) => `${SITE_URL()}/courses/${encodeURIComponent(courseId)}`;

/**
 * Welcome email for a new subscriber. `code` is null when this inbox already
 * had its gift (e.g. signed up again after unsubscribing). `launch`
 * ({ courseId, title, code }) adds a course's launch code, for sign-ups from
 * that course's page. With `alreadySubscribed`, it is just the launch code
 * for someone already on the list.
 */
const renderWelcomeEmail = ({
	code,
	unsubscribeUrl,
	isMember = false,
	launch = null,
	alreadySubscribed = false,
}) => {
	const p = (html) =>
		`<p style="margin:0 0 18px;font-family:${FONT};font-size:17px;line-height:1.65;color:${COLORS.text};">${html}</p>`;
	const codeBox = (value) =>
		`<div style="margin:0 0 22px;padding:16px;border:2px dashed ${COLORS.accent};border-radius:8px;text-align:center;font-family:'Courier New',monospace;font-size:24px;letter-spacing:.08em;color:${COLORS.heading};">${escapeHtml(value)}</div>`;
	const button = (href, label) =>
		`<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;"><tr><td style="border-radius:6px;background:${COLORS.button};">
        <a href="${escapeHtml(href)}" style="display:inline-block;padding:13px 26px;font-family:${SANS};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;">${label}</a>
      </td></tr></table>`;

	const launchBlock = launch
		? `${p(`Your code for <strong>${escapeHtml(launch.title)}</strong>:`)}
      ${codeBox(launch.code)}
      ${p("Enter it at checkout when the course opens. We'll announce the release in this newsletter.")}
      ${button(courseUrl(launch.courseId), 'See the course')}`
		: '';

	const giftBlock = code
		? `${p('As a thank-you, choose any ebook from our publications, free. Your gift code:')}
      ${codeBox(code)}
      ${button(claimUrl(code), 'Choose your free ebook')}
      ${p('Open any publication and choose <em>Claim free with gift code</em>. We\'ll email the book to this address as a PDF. The code works once.')}`
		: '';

	const intro =
		"You'll receive our research, new publications and news from the Jing Wu Foundation (Jing Wu Pai, 京武派).";
	const heading = alreadySubscribed && launch ? `Your code for ${launch.title}` : 'Thank you for subscribing';

	const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(heading)}</title>
</head>
<body style="margin:0;padding:0;background:${COLORS.page};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${COLORS.page};">
<tr><td align="center" style="padding:32px 12px;">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:${COLORS.card};border-radius:10px;overflow:hidden;">
    <tr><td align="center" style="background:${COLORS.header};padding:22px 24px;">
      <img src="${LOGO_URL}" width="56" height="56" alt="Jing Wu Foundation" style="display:block;border:0;margin:0 auto 8px;">
      <div style="font-family:${FONT};font-size:20px;letter-spacing:.04em;color:#ffffff;">Jing Wu Foundation</div>
    </td></tr>
    <tr><td style="padding:36px 40px 18px;">
      <h1 style="margin:0 0 18px;font-family:${FONT};font-size:26px;line-height:1.3;font-weight:normal;color:${COLORS.heading};">${escapeHtml(heading)}</h1>
      ${p(alreadySubscribed ? "You're already on our newsletter, so here is the code you asked for." : intro)}
      ${!alreadySubscribed && isMember ? p('As a member of our community you were already on the list, so nothing else changes for you.') : ''}
      ${launchBlock}
      ${alreadySubscribed ? '' : giftBlock}
    </td></tr>
  </table>
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">
    <tr><td align="center" style="padding:22px 24px;font-family:${SANS};font-size:12px;line-height:1.6;color:${COLORS.muted};">
      You're receiving this because you signed up at jingwupai.org.<br>
      <a href="${escapeHtml(unsubscribeUrl)}" style="color:${COLORS.muted};text-decoration:underline;">Unsubscribe</a>
      &nbsp;&middot;&nbsp;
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
		alreadySubscribed ? "You're already on our newsletter, so here is the code you asked for." : intro,
		'',
		...(!alreadySubscribed && isMember
			? ['As a member of our community you were already on the list, so nothing else changes for you.', '']
			: []),
		...(launch
			? [
					`Your code for ${launch.title}:`,
					'',
					`    ${launch.code}`,
					'',
					"Enter it at checkout when the course opens. We'll announce the release in this newsletter.",
					`See the course: ${courseUrl(launch.courseId)}`,
					'',
			  ]
			: []),
		...(code && !alreadySubscribed
			? [
					'As a thank-you, choose any ebook from our publications, free. Your gift code:',
					'',
					`    ${code}`,
					'',
					`Choose your free ebook: ${claimUrl(code)}`,
					"Open any publication and choose \"Claim free with gift code\". We'll email the book to this address as a PDF. The code works once.",
					'',
			  ]
			: []),
		'---',
		"You're receiving this because you signed up at jingwupai.org.",
		`Unsubscribe: ${unsubscribeUrl}`,
	].join('\n');

	return {
		subject: alreadySubscribed && launch
			? `Your code for ${launch.title}`
			: launch && code
			? `Welcome: your code for ${launch.title}, and a free ebook`
			: launch
			? `Welcome, and your code for ${launch.title}`
			: code
			? 'Welcome, and your free ebook'
			: 'Welcome to the Jing Wu Foundation newsletter',
		html,
		text,
	};
};

module.exports = {
	generateGiftCode,
	normalizeGiftCode,
	giftKey,
	maskEmail,
	renderWelcomeEmail,
	isDisposableEmail,
	hashIp,
	getGiftOffer,
	GIFTS_PER_IP,
	GIFT_IP_WINDOW_DAYS,
};
