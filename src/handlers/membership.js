const Stripe = require('stripe');
const { MembershipStore, KIND, LIVE, paypalMembershipUser } = require('../models/membership');
const { StripeCustomerStore } = require('../models/stripe');
const { authenticationToken, requireAdmin, optionalAuth } = require('../middleware/auth');
const { PAYPAL_BASE_URL, getPayPalAccessToken, getPayPalSubscription } = require('../utilis/paypalApi');
const { sendMail } = require('../utilis/mailer');
const { renewalTerms, recordConsent, sendConfirmation, sendReminders } = require('../utilis/membershipRenewal');

/**
 * Series membership: join (Stripe or PayPal), confirm on return, cancel,
 * and the admin settings. Webhooks from both providers hand membership
 * events to handleStripeMembershipEvent / handlePayPalMembershipSubscription.
 */

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const SITE_URL = () => (process.env.FRONTEND_URL || 'https://www.jingwupai.org').replace(/\/$/, '');
const PRODUCT_NAME = 'Jing Wu Series Pass';

class MembershipError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.status = status;
	}
}

const fail = (res, err, what) => {
	if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
	console.error(`Membership: could not ${what}:`, err.message);
	return res.status(500).json({ error: `Could not ${what}. Please try again.` });
};

/** What the dashboard and Series page need about someone's membership */
const summary = (row) =>
	row && {
		status: row.status,
		has_access: !!row.has_access,
		provider: row.status === 'granted' ? 'granted' : row.paypal_subscription_id ? 'paypal' : 'stripe',
		current_period_end: row.current_period_end,
		cancel_at_period_end: !!row.cancel_at_period_end,
		price_cents: row.price_cents,
		plan: row.plan === 'yearly' ? 'yearly' : 'monthly',
	};

/* ─── PayPal plan: one per price, made when first needed ─── */

const paypalApi = async (path, { method = 'GET', body } = {}) => {
	const token = await getPayPalAccessToken();
	const response = await fetch(`${PAYPAL_BASE_URL}${path}`, {
		method,
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
		body: body ? JSON.stringify(body) : undefined,
	});
	const text = await response.text();
	const data = text ? JSON.parse(text) : {};
	if (!response.ok) throw new Error(data.message || data.error_description || `PayPal error ${response.status}`);
	return data;
};

/** The PayPal plan for the current price (a new plan when the price changes; current members keep theirs) */
const paypalPlanFor = async (store, priceCents, yearly = false) => {
	const key = yearly ? 'membership_paypal_plan_yearly' : 'membership_paypal_plan';
	const saved = JSON.parse((await store.getSetting(key)) || 'null');
	const same = saved && saved.base === PAYPAL_BASE_URL && saved.name === PRODUCT_NAME;
	if (same && saved.price_cents === priceCents) return saved.id;

	let productId = same ? saved.product_id : null;
	if (!productId) {
		const product = await paypalApi('/v1/catalogs/products', {
			method: 'POST',
			body: { name: PRODUCT_NAME, description: 'Monthly access to every Jing Wu Series', type: 'SERVICE', category: 'EDUCATIONAL_AND_TEXTBOOKS' },
		});
		productId = product.id;
	}
	const plan = await paypalApi('/v1/billing/plans', {
		method: 'POST',
		body: {
			product_id: productId,
			name: `${PRODUCT_NAME} – $${(priceCents / 100).toFixed(2)}/${yearly ? 'year' : 'month'}`,
			status: 'ACTIVE',
			billing_cycles: [
				{
					frequency: { interval_unit: yearly ? 'YEAR' : 'MONTH', interval_count: 1 },
					tenure_type: 'REGULAR',
					sequence: 1,
					total_cycles: 0,
					pricing_scheme: { fixed_price: { value: (priceCents / 100).toFixed(2), currency_code: 'USD' } },
				},
			],
			payment_preferences: { auto_bill_outstanding: true, payment_failure_threshold: 2 },
		},
	});
	await store.setSetting(
		key,
		JSON.stringify({ id: plan.id, product_id: productId, price_cents: priceCents, base: PAYPAL_BASE_URL, name: PRODUCT_NAME }),
		`PayPal plan for the ${yearly ? 'yearly' : 'monthly'} Series Pass (made automatically)`
	);
	return plan.id;
};

/**
 * Yearly started: the monthly Pass stops now (yearly covers everything it
 * did). Called after any yearly Pass is recorded.
 */
const endMonthlyForYearly = async (pool, userId) => {
	if (!userId) return;
	const res = await pool.query(
		`SELECT * FROM subscriptions
		 WHERE user_id = $1 AND subscription_type = $2 AND COALESCE(plan, 'monthly') = 'monthly'
		   AND status = ANY($3) AND (stripe_subscription_id IS NOT NULL OR paypal_subscription_id IS NOT NULL)
		   AND EXISTS (SELECT 1 FROM subscriptions y WHERE y.user_id = $1 AND y.subscription_type = $2
		               AND y.plan = 'yearly' AND y.status = 'active')`,
		[userId, KIND, LIVE]
	);
	const store = new MembershipStore(pool);
	for (const row of res.rows) {
		try {
			if (row.stripe_subscription_id) {
				await store.recordStripe(await stripe.subscriptions.cancel(row.stripe_subscription_id, { expand: ['latest_invoice'] }));
			} else {
				await paypalApi(`/v1/billing/subscriptions/${row.paypal_subscription_id}/cancel`, {
					method: 'POST',
					body: { reason: 'Moved to the yearly Series Pass' },
				});
				const sub = await getPayPalSubscription(row.paypal_subscription_id);
				if (sub) await store.recordPayPal(sub);
			}
		} catch (err) {
			console.error(`Membership: could not stop the monthly Pass of user ${userId}:`, err.message);
		}
	}
	// A monthly Pass the admin gave ends too
	await store.revokeGrant(userId);
};

/** Record a Pass; a yearly one stops the member's monthly Pass */
const afterRecord = async (pool, row) => {
	if (row?.plan === 'yearly' && row.status === 'active') await endMonthlyForYearly(pool, row.user_id);
	// The confirmation with the renewal terms, once the Pass is paid
	await sendConfirmation(pool, row).catch((err) => console.error('Membership confirmation email failed:', err.message));
	return row;
};

/** 23:59:59 Pacific on a YYYY-MM-DD day, as a Date (daylight time aware) */
const pacificEndOfDay = (day) => {
	for (const offset of ['-07:00', '-08:00']) {
		const d = new Date(`${day}T23:59:59${offset}`);
		if (Number.isNaN(d.getTime())) return d;
		const la = new Intl.DateTimeFormat('en-CA', {
			timeZone: 'America/Los_Angeles',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			hourCycle: 'h23',
		}).formatToParts(d);
		const get = (t) => la.find((p) => p.type === t)?.value;
		if (`${get('year')}-${get('month')}-${get('day')}` === day && get('hour') === '23') return d;
	}
	return new Date(`${day}T23:59:59-08:00`);
};

/* ─── Webhook hand-offs ─── */

/** A subscription with its latest invoice, so a first payment still clearing gives no access yet */
const retrieveSub = (id) => stripe.subscriptions.retrieve(id, { expand: ['latest_invoice'] });

/**
 * A verified Stripe event: handles it and returns true when it is about a
 * membership, so the general subscription code leaves it alone.
 */
const handleStripeMembershipEvent = async (event, pool) => {
	const obj = event?.data?.object || {};
	const store = new MembershipStore(pool);
	if (event.type === 'checkout.session.completed' && obj.metadata?.kind === KIND) {
		if (obj.subscription) await afterRecord(pool, await store.recordStripe(await retrieveSub(obj.subscription)));
		return true;
	}
	if (event.type.startsWith('customer.subscription.') && obj.metadata?.kind === KIND) {
		// Re-read it: events can arrive out of order
		await afterRecord(pool, await store.recordStripe(await retrieveSub(obj.id)));
		return true;
	}
	// Invoices: a payment that cleared (or failed) after the checkout
	if (event.type.startsWith('invoice.')) {
		const details = obj.parent?.subscription_details || obj.subscription_details || {};
		const subId = details.subscription || obj.subscription;
		if (details.metadata?.kind === KIND && subId) {
			await afterRecord(pool, await store.recordStripe(await retrieveSub(typeof subId === 'string' ? subId : subId.id)));
			return true;
		}
	}
	return false;
};

/** A PayPal subscription fetched from PayPal: records it if it is a membership; returns true if so */
const handlePayPalMembershipSubscription = async (sub, pool) => {
	if (!paypalMembershipUser(sub)) return false;
	await afterRecord(pool, await new MembershipStore(pool).recordPayPal(sub));
	return true;
};

/** Memberships still marked live whose period has passed: ask the provider what happened */
const refreshOverdue = async (pool) => {
	const store = new MembershipStore(pool);
	const rows = (
		await pool.query(
			`SELECT stripe_subscription_id, paypal_subscription_id FROM subscriptions
			 WHERE subscription_type = $1 AND status = ANY($2) AND current_period_end < NOW()`,
			[KIND, LIVE]
		)
	).rows;
	for (const row of rows) {
		try {
			if (row.stripe_subscription_id) {
				await store.recordStripe(await retrieveSub(row.stripe_subscription_id));
			} else if (row.paypal_subscription_id) {
				const sub = await getPayPalSubscription(row.paypal_subscription_id);
				if (sub) await store.recordPayPal(sub);
			}
		} catch (err) {
			console.error('Membership refresh failed:', err.message);
		}
	}
	return rows.length;
};

/**
 * Stop billing before an account is deleted: cancels the user's live
 * memberships at Stripe/PayPal right away. Errors are logged, not thrown,
 * so deleting the account still goes ahead.
 */
/* Where the instructor gets alerts (same inbox as Q&A emails) */
const NOTIFY_TO = () => process.env.QA_NOTIFY_EMAIL || process.env.NEWSLETTER_REPLY_TO || 'admin@jingwupai.org';

/* A Pass couldn't be stopped for a member who can no longer sign in: email
   the instructor so it can be cancelled by hand in Stripe or PayPal. */
const alertCancelFailed = async (pool, userId, row, why, err) => {
	try {
		const u = (await pool.query('SELECT name, email FROM users WHERE id = $1', [userId])).rows[0];
		const provider = row.stripe_subscription_id ? 'Stripe' : 'PayPal';
		const id = row.stripe_subscription_id || row.paypal_subscription_id;
		const who = u ? `${u.name} (${u.email}, member #${userId})` : `member #${userId}`;
		const text = [
			`The Series Pass for ${who} could not be cancelled automatically when the account was ${why}.`,
			'',
			`${provider} subscription: ${id}`,
			`Error: ${err.message}`,
			'',
			`They can no longer sign in to cancel it, so it may keep billing. Please cancel it in ${provider}.`,
		].join('\n');
		await sendMail({
			to: NOTIFY_TO(),
			subject: `Action needed: cancel a Series Pass in ${provider}`,
			text,
			html: `<div style="font-family:sans-serif;font-size:15px;line-height:1.5;max-width:600px">${text
				.replace(/&/g, '&amp;')
				.replace(/</g, '&lt;')
				.replace(/\n/g, '<br>')}</div>`,
		});
	} catch (mailErr) {
		console.error(`Could not send the cancel-failed alert for member ${userId}:`, mailErr.message);
	}
};

const cancelMembershipsForDeletedAccount = async (pool, userId) => {
	const rows = (
		await pool.query(
			`SELECT stripe_subscription_id, paypal_subscription_id FROM subscriptions
			 WHERE user_id = $1 AND subscription_type = $2 AND status = ANY($3)`,
			[userId, KIND, [...LIVE, 'incomplete']]
		)
	).rows;
	for (const row of rows) {
		try {
			if (row.stripe_subscription_id) {
				await stripe.subscriptions.cancel(row.stripe_subscription_id);
			} else if (row.paypal_subscription_id) {
				await paypalApi(`/v1/billing/subscriptions/${row.paypal_subscription_id}/cancel`, {
					method: 'POST',
					body: { reason: 'Account deleted' },
				});
			}
		} catch (err) {
			console.error(`Could not cancel membership for deleted account ${userId}:`, err.message);
			await alertCancelFailed(pool, userId, row, 'deleted', err);
		}
	}
	return rows.length;
};

/* Stop a Pass renewing; access lasts to the end of the paid period. A
   given Pass, or one already ending, has nothing to stop. */
const cancelAtPeriodEnd = async (store, row, reason) => {
	if (row.stripe_subscription_id) {
		if (row.cancel_at_period_end) return;
		await store.recordStripe(
			await stripe.subscriptions.update(row.stripe_subscription_id, { cancel_at_period_end: true, expand: ['latest_invoice'] })
		);
	} else if (row.paypal_subscription_id) {
		await paypalApi(`/v1/billing/subscriptions/${row.paypal_subscription_id}/cancel`, {
			method: 'POST',
			body: { reason },
		});
		const sub = await getPayPalSubscription(row.paypal_subscription_id);
		if (sub) await store.recordPayPal(sub);
	}
};

/* Account deactivated: the Pass stops renewing (kept to the end of the paid
   period). Returns whether one was stopped; errors are logged, not thrown, so
   deactivation still goes through. */
const cancelMembershipForDeactivatedAccount = async (pool, userId) => {
	let row = null;
	try {
		const store = new MembershipStore(pool);
		row = await store.current(userId);
		if (!row || !LIVE.includes(row.status) || (!row.stripe_subscription_id && !row.paypal_subscription_id)) return false;
		await cancelAtPeriodEnd(store, row, 'Account deactivated');
		return true;
	} catch (err) {
		console.error(`Could not stop the Series Pass for deactivated account ${userId}:`, err.message);
		if (row) await alertCancelFailed(pool, userId, row, 'deactivated', err);
		return false;
	}
};

/* ─── Routes ─── */

const membership_route = (app) => {
	const pool = app.locals.pool;
	const store = new MembershipStore(pool);

	// Hourly: re-check with Stripe/PayPal any membership whose month looks over
	// (in case a renewal webhook never arrived), then pause memberships that
	// really ended and enroll members in newly published Series
	if (process.env.NODE_ENV !== 'test') {
		const sweep = () =>
			refreshOverdue(pool)
				// Retry stopping monthly Passes of members who went yearly
				.then(async () => {
					for (const userId of await store.yearlyWithMonthly()) await endMonthlyForYearly(pool, userId);
				})
				.then(() => store.syncAll())
				// Shared articles of lessons that opened this hour get their text
				.then(() => require('../utilis/sharedArticles').syncOpenedArticles(pool))
				// Renewal reminders: before each yearly renewal, once a year for monthly
				.then(() => sendReminders(pool))
				.catch((err) => console.error('Membership sweep failed:', err.message));
		setTimeout(sweep, 60 * 1000).unref();
		setInterval(sweep, 60 * 60 * 1000).unref();
	}

	/** GET /membership: price, whether it's open, and the signed-in student's membership */
	app.get('/membership', optionalAuth, async (req, res) => {
		try {
			const settings = await store.settings();
			const row = req.user?.id ? await store.current(req.user.id) : null;
			const m = summary(row);
			return res.json({
				available: settings.available,
				price_cents: settings.price_cents,
				yearly_available: settings.yearly_available,
				yearly_price_cents: settings.yearly_price_cents,
				yearly_on_courses: settings.yearly_available && settings.yearly_on_courses,
				// Shown next to the Join buttons, word for word what a member agrees to
				renewal_terms: {
					monthly: settings.price_cents > 0 ? renewalTerms('monthly', settings.price_cents) : null,
					yearly: settings.yearly_price_cents > 0 ? renewalTerms('yearly', settings.yearly_price_cents) : null,
				},
				membership: m,
				// Monthly: the course they chose (a module a month) and switches left
				courses: m?.has_access && m.plan === 'monthly' ? await store.courseChoices(req.user.id) : null,
				// Monthly: the one Series they picked, and when they may switch it
				series: m?.has_access && m.plan === 'monthly' ? await store.seriesPick(req.user.id) : null,
			});
		} catch (err) {
			return fail(res, err, 'load the membership');
		}
	});

	/**
	 * POST /membership/checkout { provider: 'stripe' | 'paypal', plan: 'monthly' | 'yearly' } -> { url }
	 * A monthly member may move to yearly: the monthly Pass stops once the year is paid.
	 */
	app.post('/membership/checkout', authenticationToken, async (req, res) => {
		try {
			const provider = req.body?.provider === 'paypal' ? 'paypal' : 'stripe';
			const yearly = req.body?.plan === 'yearly';
			const settings = await store.settings();
			if (!(yearly ? settings.yearly_available : settings.available)) {
				throw new MembershipError(`The ${yearly ? 'yearly' : 'monthly'} Series Pass is not open yet.`, 409);
			}
			const priceCents = yearly ? settings.yearly_price_cents : settings.price_cents;
			// A paid Pass blocks a second of the same plan (monthly members may go
			// yearly). A given Pass, or a cancelled one with time left, doesn't.
			const current = await store.current(req.user.id);
			if (current?.has_access && LIVE.includes(current.status) && (current.plan === 'yearly' || !yearly)) {
				throw new MembershipError(
					current.plan === 'yearly' ? 'You already have the yearly Series Pass.' : 'You already have a Series Pass.',
					409
				);
			}
			const user = (await pool.query('SELECT id, name, email FROM users WHERE id = $1', [req.user.id])).rows[0];
			if (!user) throw new MembershipError('Account not found', 404);
			// Agreed to the automatic renewal terms shown with the Join buttons; the agreement is kept
			if (req.body?.renewal_consent !== true) {
				throw new MembershipError('Please agree to the automatic renewal terms first.');
			}
			await recordConsent(pool, { user, plan: yearly ? 'yearly' : 'monthly', priceCents, provider, ip: req.ip });

			if (provider === 'stripe') {
				const customers = new StripeCustomerStore(pool);
				let customer = await customers.findByUserId(user.id);
				if (!customer) {
					const created = await stripe.customers.create({ email: user.email, name: user.name, metadata: { userId: String(user.id) } });
					customer = await customers.create({ userId: user.id, customerId: created.id });
				}
				const meta = { kind: KIND, user_id: String(user.id), plan: yearly ? 'yearly' : 'monthly' };
				const session = await stripe.checkout.sessions.create({
					mode: 'subscription',
					customer: customer.customer_id,
					// Cards only (Apple Pay and Link run on cards): bank payments take
					// days to clear and would open the Series before the money arrives
					payment_method_types: ['card'],
					line_items: [
						{
							quantity: 1,
							price_data: {
								currency: 'usd',
								unit_amount: priceCents,
								recurring: { interval: yearly ? 'year' : 'month' },
								product_data: {
									name: `${PRODUCT_NAME}${yearly ? ' (yearly)' : ''}`,
									description: yearly
										? 'A year of the Series Pass, every course and ebook. Cancel anytime; access lasts to the end of the year.'
										: 'Monthly Series Pass. Cancel anytime.',
								},
							},
						},
					],
					allow_promotion_codes: true,
					metadata: meta,
					subscription_data: { metadata: meta },
					success_url: `${SITE_URL()}/app/membership/welcome?provider=stripe&session_id={CHECKOUT_SESSION_ID}`,
					cancel_url: `${SITE_URL()}/app/series-pass`,
				});
				return res.json({ url: session.url });
			}

			const planId = await paypalPlanFor(store, priceCents, yearly);
			const [given, ...rest] = String(user.name || '').trim().split(/\s+/);
			const sub = await paypalApi('/v1/billing/subscriptions', {
				method: 'POST',
				body: {
					plan_id: planId,
					custom_id: JSON.stringify({ t: 'sm', u: String(user.id), ...(yearly ? { p: 'y' } : {}) }),
					subscriber: { name: { given_name: given || 'Student', surname: rest.join(' ') || undefined }, email_address: user.email },
					application_context: {
						brand_name: 'Jing Wu Foundation',
						shipping_preference: 'NO_SHIPPING',
						user_action: 'SUBSCRIBE_NOW',
						return_url: `${SITE_URL()}/app/membership/welcome?provider=paypal`,
						cancel_url: `${SITE_URL()}/app/series-pass`,
					},
				},
			});
			const url = sub.links?.find((l) => l.rel === 'approve')?.href;
			if (!url) throw new Error('PayPal returned no approval link');
			return res.json({ url });
		} catch (err) {
			return fail(res, err, 'start the membership checkout');
		}
	});

	/**
	 * POST /membership/confirm { session_id } (Stripe) or { subscription_id } (PayPal):
	 * the payment page's return. Reads the subscription from the provider, so
	 * access doesn't wait on the webhook and can't be claimed with a made-up id.
	 */
	app.post('/membership/confirm', authenticationToken, async (req, res) => {
		try {
			const { session_id, subscription_id } = req.body || {};
			if (session_id) {
				const session = await stripe.checkout.sessions.retrieve(String(session_id)).catch(() => null);
				if (!session || session.metadata?.kind !== KIND || session.metadata?.user_id !== String(req.user.id)) {
					throw new MembershipError('That checkout is not your Series Pass.', 404);
				}
				if (session.subscription) {
					await afterRecord(pool, await store.recordStripe(await retrieveSub(session.subscription)));
				}
			} else if (subscription_id) {
				const sub = await getPayPalSubscription(String(subscription_id));
				if (!sub || paypalMembershipUser(sub) !== Number(req.user.id)) {
					throw new MembershipError('That subscription is not your Series Pass.', 404);
				}
				await afterRecord(pool, await store.recordPayPal(sub));
			} else {
				throw new MembershipError('session_id or subscription_id is required');
			}
			return res.json({ membership: summary(await store.current(req.user.id)) });
		} catch (err) {
			return fail(res, err, 'confirm the membership');
		}
	});

	/** POST /membership/cancel: stops renewal; access lasts to the end of the paid month */
	app.post('/membership/cancel', authenticationToken, async (req, res) => {
		try {
			const row = await store.current(req.user.id);
			if (!row || !LIVE.includes(row.status)) throw new MembershipError('You have no Series Pass to cancel.', 404);
			await cancelAtPeriodEnd(store, row, 'Cancelled by the student');
			return res.json({ membership: summary(await store.current(req.user.id)) });
		} catch (err) {
			return fail(res, err, 'cancel the membership');
		}
	});

	/** POST /membership/resume: undo a cancellation before the month ends (Stripe only; PayPal can't) */
	app.post('/membership/resume', authenticationToken, async (req, res) => {
		try {
			const row = await store.current(req.user.id);
			if (!row?.stripe_subscription_id || !row.cancel_at_period_end || !LIVE.includes(row.status)) {
				throw new MembershipError('There is no cancelled Series Pass to resume. You can get one again from the Series page.', 409);
			}
			await store.recordStripe(
				await stripe.subscriptions.update(row.stripe_subscription_id, { cancel_at_period_end: false, expand: ['latest_invoice'] })
			);
			return res.json({ membership: summary(await store.current(req.user.id)) });
		} catch (err) {
			return fail(res, err, 'resume the membership');
		}
	});

	/** POST /membership/courses { course_id }: a monthly member chooses (or switches) their course */
	app.post('/membership/courses', authenticationToken, async (req, res) => {
		try {
			const courseId = Number(req.body?.course_id);
			if (!Number.isInteger(courseId)) throw new MembershipError('Choose a course');
			return res.json(await store.chooseCourse(req.user.id, courseId));
		} catch (err) {
			return fail(res, err, 'choose the course');
		}
	});

	/** POST /membership/series { course_id }: a monthly member picks (or switches) their Series */
	app.post('/membership/series', authenticationToken, async (req, res) => {
		try {
			const courseId = Number(req.body?.course_id);
			if (!Number.isInteger(courseId)) throw new MembershipError('Choose a Series');
			return res.json(await store.pickSeries(req.user.id, courseId));
		} catch (err) {
			return fail(res, err, 'pick the Series');
		}
	});

	/* Admin */

	/** POST /admin/membership/grant { user_id, until: 'YYYY-MM-DD' }: give a Monthly Pass (no payment) until that day */
	app.post('/admin/membership/grant', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const userId = Number(req.body?.user_id);
			const until = String(req.body?.until || '');
			if (!Number.isInteger(userId)) throw new MembershipError('Choose a member', 400);
			if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new MembershipError('Choose the date the Pass ends', 400);
			// To the end of that day, Pacific (PDT or PST, whichever that day is in)
			const end = pacificEndOfDay(until);
			if (Number.isNaN(end.getTime()) || end <= new Date()) throw new MembershipError('The end date must be in the future', 400);
			const row = await store.grant(userId, end, req.user.id);
			if (!row) throw new MembershipError('Member not found', 404);
			return res.status(201).json({ membership: summary({ ...row, has_access: true }) });
		} catch (err) {
			return fail(res, err, 'give the Series Pass');
		}
	});

	/** DELETE /admin/membership/grant/:userId: end a Pass the admin gave */
	app.delete('/admin/membership/grant/:userId', authenticationToken, requireAdmin, async (req, res) => {
		try {
			await store.revokeGrant(Number(req.params.userId));
			return res.status(204).end();
		} catch (err) {
			return fail(res, err, 'remove the Series Pass');
		}
	});

	app.get('/admin/membership', authenticationToken, requireAdmin, async (req, res) => {
		try {
			return res.json({ ...(await store.settings()), members: await store.members() });
		} catch (err) {
			return fail(res, err, 'load the membership');
		}
	});

	/** PUT /admin/membership { enabled?, price_cents?, yearly_price_cents?, yearly_on_courses? } — a new price applies to new members only */
	app.put('/admin/membership', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const { enabled, price_cents, yearly_price_cents, yearly_on_courses } = req.body || {};
			return res.json(await store.saveSettings({ enabled, price_cents, yearly_price_cents, yearly_on_courses }));
		} catch (err) {
			return fail(res, err, 'save the membership settings');
		}
	});
};

module.exports = {
	membership_route,
	pacificEndOfDay,
	handleStripeMembershipEvent,
	handlePayPalMembershipSubscription,
	refreshOverdue,
	cancelMembershipsForDeletedAccount,
	cancelMembershipForDeactivatedAccount,
};
