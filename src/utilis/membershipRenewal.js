/**
 * California's automatic renewal law, as a basic online subscription meets it:
 * the renewal terms shown next to the Join buttons and agreed to separately
 * (the agreement kept), a confirmation email once the Pass is paid, and a
 * reminder before each yearly renewal (once a year for monthly members).
 * Members cancel online from the Series Pass page.
 */
const { sendMail, isConfigured } = require('./mailer');
const { escapeHtml } = require('./newsletterTemplate');
const { layout, p, button, SIGN_OFF, SIGN_OFF_TEXT, SITE_URL } = require('./publicationFeedbackEmails');

const KIND = 'series_membership';
const PASS_URL = () => `${SITE_URL()}/app/series-pass`;
const money = (cents) => `$${(Number(cents) / 100).toFixed(2)}`;
const period = (plan) => (plan === 'yearly' ? 'year' : 'month');
const HOW_TO_CANCEL = 'Cancel anytime online: open Series Pass in the menu of your account and choose Cancel Series Pass.';

/** The renewal terms, word for word as shown next to the Join buttons and kept with the member's agreement */
const renewalTerms = (plan, priceCents) =>
	`Your Series Pass renews automatically every ${period(plan)} at ${money(priceCents)}, charged to the payment method you use today, until you cancel. ` +
	`Cancel anytime online from the Series Pass page in your account; you keep access to the end of the ${period(plan)} you paid for. ` +
	'All payments are final, with no refunds for unused time.';

/** Keeps the member's agreement to the renewal terms (the law asks for at least three years) */
const recordConsent = (pool, { user, plan, priceCents, provider, ip }) =>
	pool.query(
		`INSERT INTO membership_renewal_consents (user_id, email, plan, price_cents, provider, terms, ip)
		 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
		[user.id, user.email, plan, priceCents, provider, renewalTerms(plan, priceCents), ip || null]
	);

const formatDate = (d) =>
	new Date(d).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: 'long', day: 'numeric' });

const render = ({ heading, subject, name, lines, footer }) => {
	const greeting = name ? `Dear ${String(name).trim().split(/\s+/)[0]},` : 'Hello,';
	const body = [greeting, ...lines].map((l) => p(escapeHtml(l))).join('\n') + button(PASS_URL(), 'Your Series Pass') + p(SIGN_OFF);
	const text = [greeting, ...lines, `Your Series Pass: ${PASS_URL()}`, SIGN_OFF_TEXT].join('\n\n');
	return { subject, html: layout(heading, body, footer), text };
};

const FOOTER = 'You are receiving this because you have a Series Pass on jingwupai.org.';

/** The confirmation after the first payment: what was bought, the renewal terms, how to cancel */
const renderConfirmation = (row, name) =>
	render({
		heading: 'Your Series Pass',
		subject: 'Your Series Pass: confirmation and renewal terms',
		name,
		footer: FOOTER,
		lines: [
			`Thank you for joining. Your ${row.plan === 'yearly' ? 'yearly' : 'monthly'} Series Pass is active.`,
			`It renews automatically every ${period(row.plan)} at ${money(row.price_cents)}, charged to the payment method you used, until you cancel.` +
				(row.current_period_end ? ` The next payment is on ${formatDate(row.current_period_end)}.` : ''),
			`${HOW_TO_CANCEL} You keep access to the end of the ${period(row.plan)} you paid for.`,
			'All payments are final, with no refunds for unused time. The full terms are in our Terms of Service.',
		],
	});

/** The reminder before a renewal */
const renderReminder = (row, name) =>
	render({
		heading: 'Your Series Pass renews soon',
		subject: `Your Series Pass renews on ${formatDate(row.current_period_end)}`,
		name,
		footer: FOOTER,
		lines: [
			`Your ${row.plan === 'yearly' ? 'yearly' : 'monthly'} Series Pass renews automatically on ${formatDate(row.current_period_end)} at ${money(row.price_cents)}, charged to the payment method on file, and every ${period(row.plan)} after that until you cancel.`,
			`If you want to keep it, there is nothing to do. ${HOW_TO_CANCEL} You keep access to the end of the ${period(row.plan)} you paid for.`,
			'All payments are final, with no refunds for unused time.',
		],
	});

/** Claims a notice so it goes once; returns false if it was already sent */
const claim = async (pool, subscriptionId, kind) =>
	(
		await pool.query(
			`INSERT INTO membership_notices (subscription_id, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1`,
			[subscriptionId, kind]
		)
	).rowCount > 0;

const send = async (pool, row, kind, render) => {
	if (!isConfigured() || !(await claim(pool, row.id, kind))) return false;
	try {
		const user = (await pool.query('SELECT name, email FROM users WHERE id = $1', [row.user_id])).rows[0];
		if (!user?.email) return false;
		await sendMail({ to: user.email, ...render(row, user.name) });
		return true;
	} catch (err) {
		// Not sent: free the claim so the next pass tries again
		await pool.query('DELETE FROM membership_notices WHERE subscription_id = $1 AND kind = $2', [row.id, kind]).catch(() => {});
		console.error(`Membership: could not send the ${kind} email for subscription ${row.id}:`, err.message);
		return false;
	}
};

/** A paid Pass that is live: confirmation once (never for a Pass the admin gave) */
const sendConfirmation = async (pool, row) => {
	if (!row?.id || !['active', 'trialing'].includes(row.status)) return false;
	if (!row.stripe_subscription_id && !row.paypal_subscription_id) return false;
	// New sign-ups only: members who joined before these emails existed don't get a "thank you for joining" at renewal
	if (!row.created_at || Date.now() - new Date(row.created_at).getTime() > 3 * 86400000) return false;
	return send(pool, row, 'confirmation', renderConfirmation);
};

const YEARLY_NOTICE_DAYS = 30;

/**
 * Renewal reminders (hourly sweep): a yearly Pass that renews within 30 days
 * gets one per renewal; a monthly Pass gets one a year, after each anniversary
 * of joining. Passes that are cancelled (won't renew) get none.
 */
const sendReminders = async (pool) => {
	if (!isConfigured()) return 0;
	const rows = (
		await pool.query(
			`SELECT s.*,
			        FLOOR(EXTRACT(EPOCH FROM (NOW() - s.created_at)) / (365.25 * 86400))::int AS years
			 FROM subscriptions s
			 WHERE s.subscription_type = $1 AND s.status = 'active' AND NOT COALESCE(s.cancel_at_period_end, false)
			   AND (s.stripe_subscription_id IS NOT NULL OR s.paypal_subscription_id IS NOT NULL)
			   AND s.current_period_end > NOW()
			   AND (
			     (s.plan = 'yearly' AND s.current_period_end <= NOW() + make_interval(days => $2))
			     OR (COALESCE(s.plan, 'monthly') = 'monthly' AND s.created_at <= NOW() - INTERVAL '1 year')
			   )`,
			[KIND, YEARLY_NOTICE_DAYS]
		)
	).rows;
	let sent = 0;
	for (const row of rows) {
		const kind =
			row.plan === 'yearly'
				? `renewal:${new Date(row.current_period_end).toISOString().slice(0, 10)}`
				: `annual:${row.years}`;
		if (await send(pool, row, kind, renderReminder)) sent += 1;
	}
	return sent;
};

module.exports = { renewalTerms, recordConsent, sendConfirmation, sendReminders, renderConfirmation, renderReminder };
