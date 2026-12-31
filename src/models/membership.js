/**
 * Series membership: a monthly or yearly subscription (Stripe or PayPal).
 * Yearly opens every published course and Series. Monthly opens the one
 * Series the member picks (switchable once a month; a Series they leave keeps
 * what was released while it was theirs) and one course, a module a month
 * (3 course switches a year).
 *
 * Access is granted through ordinary enrollments, so course pages, progress
 * and the dashboard work as for a bought Series. Enrollments the membership
 * grants are marked `granted_by_membership`; when the membership ends they
 * are paused (is_active = false), never deleted, so progress survives and a
 * returning member picks up where they left off. Series bought outright are
 * never touched.
 *
 * Subscriptions live in the shared `subscriptions` table with
 * subscription_type = 'series_membership'.
 */

const KIND = 'series_membership';

/* Statuses that give access whatever the date: paying, trialing, or Stripe
   still retrying a failed payment */
const LIVE = ['active', 'trialing', 'past_due'];

/* A member who cancels keeps the month they paid for; a membership that
   ended because payments failed ("unpaid", "suspended", or cancelled by
   Stripe for non-payment, recorded with the period ending then) doesn't */
const ACCESS_SQL = `(s.status = ANY('{active,trialing,past_due}') OR (s.status = ANY('{cancelled,granted}') AND s.current_period_end > NOW()))`;

/* A Pass the admin gave (no payment): status 'granted', no Stripe or PayPal
   id, access until current_period_end */
const GRANTED = 'granted';

/** Stripe's and PayPal's statuses, in our words */
const normaliseStatus = (status) => {
	const s = String(status || '').toLowerCase();
	if (s === 'canceled') return 'cancelled';
	if (s === 'approval_pending' || s === 'approved') return 'incomplete';
	return s || 'incomplete';
};

/** A Stripe subscription's billing period (on its item since API version 2025-03-31.basil) */
const stripePeriod = (sub) => {
	const item = sub.items?.data?.[0] || {};
	const start = item.current_period_start ?? sub.current_period_start;
	const end = item.current_period_end ?? sub.current_period_end;
	return {
		start: start ? new Date(start * 1000) : null,
		end: end ? new Date(end * 1000) : null,
	};
};

/** The plan a PayPal membership was bought on ('y' in its custom_id = yearly) */
const paypalMembershipPlan = (sub) => {
	try {
		return JSON.parse(sub?.custom_id || '').p === 'y' ? 'yearly' : 'monthly';
	} catch {
		return 'monthly';
	}
};

/** The membership's details from a PayPal custom_id, or null if it isn't one */
const paypalMembershipUser = (sub) => {
	try {
		const meta = JSON.parse(sub?.custom_id || '');
		return meta.t === 'sm' && Number.isInteger(Number(meta.u)) ? Number(meta.u) : null;
	} catch {
		return null;
	}
};

const addMonth = (date, months = 1) => {
	const d = new Date(date);
	const day = d.getUTCDate();
	d.setUTCDate(1);
	d.setUTCMonth(d.getUTCMonth() + months);
	const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
	d.setUTCDate(Math.min(day, last));
	return d;
};

/** How many course switches a monthly member gets in 12 months */
const SWITCHES_PER_YEAR = 3;

class MembershipStore {
	constructor(pool) {
		this.pool = pool;
	}

	/* ─── Settings ─── */

	async getSetting(key) {
		const res = await this.pool.query('SELECT setting_value FROM system_settings WHERE setting_key = $1', [key]);
		return res.rows[0]?.setting_value ?? null;
	}

	async setSetting(key, value, description) {
		await this.pool.query(
			`INSERT INTO system_settings (setting_key, setting_value, description)
			 VALUES ($1, $2, $3)
			 ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = CURRENT_TIMESTAMP`,
			[key, String(value), description || null]
		);
	}

	/**
	 * { enabled, price_cents (monthly), yearly_price_cents }: members can join a
	 * plan only when the Pass is enabled and that plan has a price
	 */
	async settings() {
		const [enabled, price, yearly, onCourses] = await Promise.all([
			this.getSetting('membership_enabled'),
			this.getSetting('membership_price_cents'),
			this.getSetting('membership_yearly_price_cents'),
			this.getSetting('membership_yearly_on_courses'),
		]);
		const on = enabled === 'true';
		const price_cents = Number(price) || 0;
		const yearly_price_cents = Number(yearly) || 0;
		return {
			enabled: on,
			price_cents,
			yearly_price_cents,
			available: on && price_cents > 0,
			yearly_available: on && yearly_price_cents > 0,
			// Course pages offer the yearly Pass next to buying the course (off until there are enough courses)
			yearly_on_courses: onCourses === 'true',
		};
	}

	async saveSettings({ enabled, price_cents, yearly_price_cents, yearly_on_courses }) {
		if (yearly_on_courses !== undefined) {
			await this.setSetting(
				'membership_yearly_on_courses',
				yearly_on_courses ? 'true' : 'false',
				'Course pages offer the yearly Series Pass next to buying the course'
			);
		}
		if (yearly_price_cents !== undefined) {
			const cents = Number(yearly_price_cents);
			if (!Number.isInteger(cents) || cents < 100 || cents > 1000000) {
				throw Object.assign(new Error('The yearly price must be between $1 and $10,000.'), { status: 400 });
			}
			await this.setSetting('membership_yearly_price_cents', cents, 'Series Pass yearly price, in cents');
		}
		if (price_cents !== undefined) {
			const cents = Number(price_cents);
			if (!Number.isInteger(cents) || cents < 100 || cents > 100000) {
				throw Object.assign(new Error('The price must be between $1 and $1,000 a month.'), { status: 400 });
			}
			await this.setSetting('membership_price_cents', cents, 'Series Pass monthly price, in cents');
		}
		if (enabled !== undefined) {
			await this.setSetting('membership_enabled', enabled ? 'true' : 'false', 'Series Pass open to new students');
		}
		return this.settings();
	}

	/* ─── Members ─── */

	/** The user's membership that matters most: one giving access, else the latest */
	async current(userId) {
		const res = await this.pool.query(
			`SELECT s.*, ${ACCESS_SQL} AS has_access
			 FROM subscriptions s
			 WHERE s.user_id = $1 AND s.subscription_type = $2
			 ORDER BY ${ACCESS_SQL} DESC, (s.plan = 'yearly') DESC NULLS LAST, (s.status = 'granted') ASC, s.current_period_end DESC NULLS LAST, s.id DESC
			 LIMIT 1`,
			[userId, KIND]
		);
		return res.rows[0] || null;
	}

	async hasAccess(userId) {
		return !!(await this.current(userId))?.has_access;
	}

	/**
	 * Series Pass articles: open to Pass members, and to every signed-in
	 * member while the Pass isn't open to join (the free period)
	 */
	async seriesArticlesOpen(userId) {
		if (await this.hasAccess(userId)) return true;
		const s = await this.settings();
		return !(s.available || s.yearly_available);
	}

	/** 'yearly' or 'monthly' while the Pass gives access, else null */
	async planWithAccess(userId) {
		const row = await this.current(userId);
		return row?.has_access ? (row.plan === 'yearly' ? 'yearly' : 'monthly') : null;
	}

	/**
	 * Make the user's enrollments match their Pass:
	 * - yearly: every published course (not Coming soon), whole;
	 * - monthly: the Series they picked, whole, the Series they left (as far
	 *   as released while theirs: see lessonGate), and the courses they chose,
	 *   as far as released (the current choice releases a module a month);
	 * - no Pass: everything the Pass granted is paused (kept, never deleted).
	 * Courses bought outright are never touched.
	 */
	async syncAccess(userId) {
		const plan = await this.planWithAccess(userId);
		await this.releaseModules(userId, plan === 'monthly');
		const grant = (whereSql, modulesSql) =>
			this.pool.query(
				`INSERT INTO user_courses (user_id, course_id, start_date, progress, is_active, granted_by_membership, membership_modules)
				 SELECT $1, c.id, CURRENT_DATE, 0, true, true, ${modulesSql}
				 FROM courses c
				 WHERE c.is_published AND NOT COALESCE(c.coming_soon, false) AND ${whereSql}
				 ON CONFLICT (user_id, course_id) DO UPDATE
				   SET is_active = true, membership_modules = EXCLUDED.membership_modules, updated_at = CURRENT_TIMESTAMP
				   WHERE user_courses.granted_by_membership`,
				[userId]
			);
		if (plan === 'yearly') {
			await grant('true', 'NULL::integer');
		} else if (plan === 'monthly') {
			await grant(
				`c.is_series AND c.id IN (SELECT course_id FROM membership_series_picks WHERE user_id = $1
				                         UNION SELECT course_id FROM membership_series_kept WHERE user_id = $1)`,
				'NULL::integer'
			);
			await grant(
				`c.id IN (SELECT course_id FROM membership_course_choices WHERE user_id = $1) AND NOT c.is_series`,
				`(SELECT released_modules FROM membership_course_choices WHERE user_id = $1 AND course_id = c.id)`
			);
		}
		// Pause what this plan doesn't cover (all of it, without a Pass)
		const keep =
			plan === 'yearly'
				? `c.is_published AND NOT COALESCE(c.coming_soon, false)`
				: plan === 'monthly'
					? `c.is_published AND NOT COALESCE(c.coming_soon, false)
					   AND ((c.is_series AND c.id IN (SELECT course_id FROM membership_series_picks WHERE user_id = $1
					                                 UNION SELECT course_id FROM membership_series_kept WHERE user_id = $1))
					        OR (NOT c.is_series AND c.id IN (SELECT course_id FROM membership_course_choices WHERE user_id = $1)))`
					: 'false';
		await this.pool.query(
			`UPDATE user_courses uc SET is_active = false, updated_at = CURRENT_TIMESTAMP
			 FROM courses c
			 WHERE c.id = uc.course_id AND uc.user_id = $1 AND uc.granted_by_membership AND uc.is_active AND NOT (${keep})`,
			[userId]
		);
		return !!plan;
	}

	/**
	 * A monthly member's current course: open the modules that are due (one a
	 * month). Paused (no release date) while they have no monthly Pass; the
	 * next module comes a month after the Pass resumes.
	 */
	async releaseModules(userId, active) {
		const res = await this.pool.query(
			'SELECT * FROM membership_course_choices WHERE user_id = $1 AND is_current',
			[userId]
		);
		const choice = res.rows[0];
		if (!choice) return;
		if (!active) {
			if (choice.next_release_at) {
				await this.pool.query('UPDATE membership_course_choices SET next_release_at = NULL WHERE id = $1', [choice.id]);
			}
			return;
		}
		let released = choice.released_modules;
		let next = choice.next_release_at ? new Date(choice.next_release_at) : addMonth(new Date());
		while (next <= new Date()) {
			released += 1;
			next = addMonth(next);
		}
		if (released !== choice.released_modules || +next !== +new Date(choice.next_release_at || 0)) {
			await this.pool.query('UPDATE membership_course_choices SET released_modules = $2, next_release_at = $3 WHERE id = $1', [
				choice.id,
				released,
				next,
			]);
		}
	}

	/** A monthly member's courses: the current choice, the others they released, and switches left */
	async courseChoices(userId) {
		const [choices, switches] = await Promise.all([
			this.pool.query(
				`SELECT ch.course_id, ch.released_modules, ch.next_release_at, ch.is_current, c.title,
				        (SELECT COUNT(*)::int FROM modules m WHERE m.course_id = ch.course_id) AS module_count
				 FROM membership_course_choices ch JOIN courses c ON c.id = ch.course_id
				 WHERE ch.user_id = $1 ORDER BY ch.is_current DESC, ch.created_at DESC`,
				[userId]
			),
			this.pool.query(
				`SELECT switched_at FROM membership_course_switches
				 WHERE user_id = $1 AND switched_at > NOW() - interval '12 months' ORDER BY switched_at`,
				[userId]
			),
		]);
		const used = switches.rows.length;
		return {
			choices: choices.rows,
			switches_left: Math.max(0, SWITCHES_PER_YEAR - used),
			// When the oldest switch in the window expires, one more is free
			next_switch_at: used >= SWITCHES_PER_YEAR ? addMonth(switches.rows[0].switched_at, 12) : null,
		};
	}

	/** A monthly member chooses (or switches to) a course */
	async chooseCourse(userId, courseId) {
		const plan = await this.planWithAccess(userId);
		if (plan !== 'monthly') {
			throw Object.assign(new Error(plan === 'yearly' ? 'Your yearly Pass already includes every course.' : 'Choosing a course needs a monthly Series Pass.'), { status: 409 });
		}
		const course = (
			await this.pool.query('SELECT id, is_published, coming_soon, is_series FROM courses WHERE id = $1', [courseId])
		).rows[0];
		if (!course || !course.is_published || course.coming_soon) {
			throw Object.assign(new Error('That course is not open yet.'), { status: 404 });
		}
		if (course.is_series) throw Object.assign(new Error('Pick a Series with your Series choice instead.'), { status: 409 });
		const owned = await this.pool.query(
			'SELECT 1 FROM user_courses WHERE user_id = $1 AND course_id = $2 AND is_active AND NOT COALESCE(granted_by_membership, false)',
			[userId, courseId]
		);
		if (owned.rowCount) throw Object.assign(new Error('You already have this course.'), { status: 409 });

		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			// One choice at a time per member (a double click can't spend two switches)
			await client.query("SELECT pg_advisory_xact_lock(hashtext('membership_course_choice'), $1)", [userId]);
			const current = (
				await client.query('SELECT * FROM membership_course_choices WHERE user_id = $1 AND is_current', [userId])
			).rows[0];
			if (current?.course_id === courseId) {
				await client.query('ROLLBACK');
				return this.courseChoices(userId);
			}
			if (current) {
				// Moving on from a course they've since bought outright costs no switch
				const bought = await client.query(
					`SELECT 1 FROM user_courses WHERE user_id = $1 AND course_id = $2 AND is_active AND NOT COALESCE(granted_by_membership, false)`,
					[userId, current.course_id]
				);
				if (!bought.rowCount) {
					const used = await client.query(
						`SELECT switched_at FROM membership_course_switches
						 WHERE user_id = $1 AND switched_at > NOW() - interval '12 months' ORDER BY switched_at`,
						[userId]
					);
					if (used.rows.length >= SWITCHES_PER_YEAR) {
						const opens = addMonth(used.rows[0].switched_at, 12);
						throw Object.assign(
							new Error(
								`You've used your ${SWITCHES_PER_YEAR} course switches for now. The next one opens ${opens.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/Los_Angeles' })}.`
							),
							{ status: 409 }
						);
					}
					await client.query('INSERT INTO membership_course_switches (user_id, from_course_id, to_course_id) VALUES ($1, $2, $3)', [
						userId,
						current.course_id,
						courseId,
					]);
				}
				// The old course keeps what it released, but stops releasing
				await client.query('UPDATE membership_course_choices SET is_current = false, next_release_at = NULL WHERE id = $1', [current.id]);
			}
			// A course chosen before picks up where it was; a new one opens its first module
			await client.query(
				`INSERT INTO membership_course_choices (user_id, course_id, released_modules, next_release_at, is_current)
				 VALUES ($1, $2, 1, NOW() + interval '1 month', true)
				 ON CONFLICT (user_id, course_id) DO UPDATE SET is_current = true, next_release_at = NOW() + interval '1 month'`,
				[userId, courseId]
			);
			await client.query('COMMIT');
		} catch (err) {
			await client.query('ROLLBACK').catch(() => {});
			throw err;
		} finally {
			client.release();
		}
		await this.syncAccess(userId);
		return this.courseChoices(userId);
	}

	/** A monthly member's Series: which one, and when they may switch again */
	async seriesPick(userId) {
		const row = (
			await this.pool.query(
				`SELECT p.course_id, p.picked_at, c.title FROM membership_series_picks p JOIN courses c ON c.id = p.course_id WHERE p.user_id = $1`,
				[userId]
			)
		).rows[0];
		// Series they left, still open as far as released while theirs
		const kept = (await this.pool.query('SELECT course_id FROM membership_series_kept WHERE user_id = $1', [userId])).rows.map(
			(r) => r.course_id
		);
		if (!row) return { course_id: null, title: null, picked_at: null, next_switch_at: null, kept };
		const next = addMonth(row.picked_at);
		return { ...row, next_switch_at: next > new Date() ? next : null, kept };
	}

	/** A monthly member picks (or switches) their Series; the one they leave keeps what's released so far */
	async pickSeries(userId, courseId) {
		const plan = await this.planWithAccess(userId);
		if (plan !== 'monthly') {
			throw Object.assign(new Error(plan === 'yearly' ? 'Your yearly Pass already includes every Series.' : 'Picking a Series needs a monthly Series Pass.'), { status: 409 });
		}
		const course = (await this.pool.query('SELECT id, is_published, coming_soon, is_series FROM courses WHERE id = $1', [courseId])).rows[0];
		if (!course || !course.is_series) throw Object.assign(new Error('That is not a Series.'), { status: 404 });
		if (!course.is_published || course.coming_soon) throw Object.assign(new Error('That Series is not open yet.'), { status: 404 });

		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			await client.query("SELECT pg_advisory_xact_lock(hashtext('membership_series_pick'), $1)", [userId]);
			const current = (await client.query('SELECT * FROM membership_series_picks WHERE user_id = $1', [userId])).rows[0];
			if (current?.course_id === courseId) {
				await client.query('ROLLBACK');
				return this.seriesPick(userId);
			}
			if (current && addMonth(current.picked_at) > new Date()) {
				const opens = addMonth(current.picked_at);
				throw Object.assign(
					new Error(
						`You can switch your Series once a month. Your next switch opens ${opens.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/Los_Angeles' })}.`
					),
					{ status: 409 }
				);
			}
			// The Series they leave keeps what's been released so far; the one they pick opens whole
			if (current) {
				await client.query(
					`INSERT INTO membership_series_kept (user_id, course_id, closed_at) VALUES ($1, $2, NOW())
					 ON CONFLICT (user_id, course_id) DO UPDATE SET closed_at = NOW()`,
					[userId, current.course_id]
				);
			}
			await client.query('DELETE FROM membership_series_kept WHERE user_id = $1 AND course_id = $2', [userId, courseId]);
			await client.query(
				`INSERT INTO membership_series_picks (user_id, course_id, picked_at) VALUES ($1, $2, NOW())
				 ON CONFLICT (user_id) DO UPDATE SET course_id = EXCLUDED.course_id, picked_at = NOW()`,
				[userId, courseId]
			);
			await client.query('COMMIT');
		} catch (err) {
			await client.query('ROLLBACK').catch(() => {});
			throw err;
		} finally {
			client.release();
		}
		await this.syncAccess(userId);
		return this.seriesPick(userId);
	}

	/**
	 * What the Pass opens of the playlists: { all } (yearly), or the picked
	 * Series and, for Series they left, the time up to which videos stay open
	 * (monthly), or null without a Pass.
	 */
	async playlistAccess(userId) {
		const plan = await this.planWithAccess(userId);
		if (plan === 'yearly') return { all: true, series: null, kept: new Map() };
		if (plan !== 'monthly') return null;
		const kept = await this.pool.query('SELECT course_id, closed_at FROM membership_series_kept WHERE user_id = $1', [userId]);
		return {
			all: false,
			series: (await this.seriesPick(userId)).course_id,
			kept: new Map(kept.rows.map((r) => [r.course_id, new Date(r.closed_at)])),
		};
	}

	/**
	 * A monthly member's Series they switched away from: lessons released after
	 * this time stay closed (null: no such limit). Only while the Pass is what
	 * opens it (not bought outright, not yearly).
	 */
	async seriesCutoff(userId, courseId) {
		const res = await this.pool.query(
			`SELECT k.closed_at FROM membership_series_kept k
			 JOIN user_courses uc ON uc.user_id = k.user_id AND uc.course_id = k.course_id AND uc.is_active AND uc.granted_by_membership
			 WHERE k.user_id = $1 AND k.course_id = $2`,
			[userId, courseId]
		);
		if (!res.rows[0]) return null;
		return (await this.planWithAccess(userId)) === 'monthly' ? new Date(res.rows[0].closed_at) : null;
	}

	/**
	 * Everything that keeps lessons of a course closed to this student:
	 * modules not released yet (monthly course pick) and the cutoff of a
	 * Series they left. Use with lessonClosed().
	 */
	async lessonGate(userId, courseId) {
		const [open, cutoff] = await Promise.all([this.openModuleIds(userId, courseId), this.seriesCutoff(userId, courseId)]);
		return { open, cutoff };
	}

	/**
	 * The module ids a student may open in a course, in order, or null for all.
	 * Only a course the monthly Pass opened partly is limited.
	 */
	async openModuleIds(userId, courseId) {
		const res = await this.pool.query(
			`SELECT membership_modules FROM user_courses
			 WHERE user_id = $1 AND course_id = $2 AND is_active AND granted_by_membership AND membership_modules IS NOT NULL`,
			[userId, courseId]
		);
		if (!res.rows[0]) return null;
		const modules = await this.pool.query(
			'SELECT id FROM modules WHERE course_id = $1 ORDER BY order_sequence, id LIMIT $2',
			[courseId, res.rows[0].membership_modules]
		);
		return new Set(modules.rows.map((m) => m.id));
	}

	/** Everyone with a membership, past or present: catches memberships that ran out and newly published Series */
	async syncAll() {
		const res = await this.pool.query(
			`SELECT DISTINCT user_id FROM subscriptions WHERE subscription_type = $1
			 UNION SELECT DISTINCT user_id FROM user_courses WHERE granted_by_membership AND is_active`,
			[KIND]
		);
		for (const { user_id } of res.rows) {
			await this.syncAccess(user_id).catch((err) =>
				console.error(`Membership sync failed for user ${user_id}:`, err.message)
			);
		}
		return res.rows.length;
	}

	/** Record a membership's latest state; returns the row */
	async record({ userId, provider, providerId, status, periodStart, periodEnd, cancelAtPeriodEnd, priceCents, plan = 'monthly' }) {
		// The account was deleted (its memberships were cancelled then): nothing to record
		const exists = await this.pool.query('SELECT 1 FROM users WHERE id = $1', [userId]);
		if (!exists.rowCount) return null;
		const column = provider === 'paypal' ? 'paypal_subscription_id' : 'stripe_subscription_id';
		const res = await this.pool.query(
			`INSERT INTO subscriptions (user_id, ${column}, subscription_type, status, current_period_start,
			                            current_period_end, cancel_at_period_end, price_cents, metadata, plan)
			 VALUES ($1, $2, $3, $4, COALESCE($5, NOW()), COALESCE($6, NOW()), $7, $8, $9, $10)
			 ON CONFLICT (${column}) DO UPDATE SET
			   status = EXCLUDED.status,
			   plan = EXCLUDED.plan,
			   current_period_start = COALESCE($5, subscriptions.current_period_start),
			   current_period_end = COALESCE($6, subscriptions.current_period_end),
			   cancel_at_period_end = EXCLUDED.cancel_at_period_end,
			   price_cents = CASE WHEN EXCLUDED.price_cents > 0 THEN EXCLUDED.price_cents ELSE subscriptions.price_cents END,
			   updated_at = CURRENT_TIMESTAMP
			 WHERE subscriptions.user_id = EXCLUDED.user_id AND subscriptions.subscription_type = EXCLUDED.subscription_type
			 RETURNING *`,
			[
				userId,
				providerId,
				KIND,
				normaliseStatus(status),
				periodStart || null,
				periodEnd || null,
				!!cancelAtPeriodEnd,
				priceCents || 0,
				JSON.stringify({ description: 'Series Pass', provider }),
				plan === 'yearly' ? 'yearly' : 'monthly',
			]
		);
		if (!res.rows[0]) throw new Error(`Subscription ${providerId} belongs to another member`);
		await this.syncAccess(userId);
		return res.rows[0];
	}

	/** From a Stripe subscription object (retrieved from Stripe, or a verified webhook) */
	async recordStripe(sub) {
		const userId = Number(sub.metadata?.user_id);
		if (sub.metadata?.kind !== KIND || !Number.isInteger(userId)) return null;
		const period = stripePeriod(sub);
		// The first payment hasn't cleared yet (e.g. a bank payment still
		// processing): no access until it has
		let status = sub.status;
		const firstInvoice = sub.latest_invoice && typeof sub.latest_invoice === 'object' ? sub.latest_invoice : null;
		if (status === 'active' && firstInvoice?.billing_reason === 'subscription_create' && firstInvoice.status !== 'paid') {
			status = 'incomplete';
		}
		// Cancelled by Stripe after failed payments: the current period wasn't paid for
		if (sub.status === 'canceled' && sub.cancellation_details?.reason === 'payment_failed') {
			period.end = new Date(Math.min(Date.now(), (sub.ended_at || Date.now() / 1000) * 1000));
		}
		return this.record({
			userId,
			provider: 'stripe',
			providerId: sub.id,
			status,
			periodStart: period.start,
			periodEnd: period.end,
			cancelAtPeriodEnd: sub.cancel_at_period_end,
			priceCents: sub.items?.data?.[0]?.price?.unit_amount,
			plan: sub.items?.data?.[0]?.price?.recurring?.interval === 'year' ? 'yearly' : 'monthly',
		});
	}

	/** From a PayPal subscription fetched from PayPal (never from a webhook body) */
	async recordPayPal(sub) {
		const userId = paypalMembershipUser(sub);
		if (!userId) return null;
		const lastPaid = sub.billing_info?.last_payment?.time;
		const next = sub.billing_info?.next_billing_time;
		const status = normaliseStatus(sub.status);
		const plan = paypalMembershipPlan(sub);
		// PayPal drops next_billing_time when a subscription is cancelled; access
		// then runs to a month (or a year) after the last payment
		const periodEnd =
			status === 'active' && next ? new Date(next) : lastPaid ? addMonth(lastPaid, plan === 'yearly' ? 12 : 1) : null;
		return this.record({
			userId,
			provider: 'paypal',
			providerId: sub.id,
			status,
			periodStart: lastPaid ? new Date(lastPaid) : sub.start_time ? new Date(sub.start_time) : null,
			periodEnd,
			cancelAtPeriodEnd: status === 'cancelled',
			priceCents: Math.round(Number(sub.billing_info?.last_payment?.amount?.value || 0) * 100),
			plan,
		});
	}

	/** Members on an active yearly Pass who still have a live monthly one (to stop it) */
	async yearlyWithMonthly() {
		const res = await this.pool.query(
			`SELECT DISTINCT y.user_id FROM subscriptions y
			 JOIN subscriptions m ON m.user_id = y.user_id AND m.subscription_type = y.subscription_type
			 WHERE y.subscription_type = $1 AND y.plan = 'yearly' AND y.status = 'active'
			   AND COALESCE(m.plan, 'monthly') = 'monthly' AND m.status = ANY($2)`,
			[KIND, [...LIVE, 'granted']]
		);
		return res.rows.map((r) => r.user_id);
	}

	/** Admin: give a member a Monthly Pass until a date (replaces a Pass given before) */
	async grant(userId, until, adminId) {
		const exists = await this.pool.query('SELECT 1 FROM users WHERE id = $1', [userId]);
		if (!exists.rowCount) return null;
		await this.revokeGrant(userId, { sync: false });
		const res = await this.pool.query(
			`INSERT INTO subscriptions (user_id, subscription_type, status, current_period_start, current_period_end,
			                            cancel_at_period_end, price_cents, metadata, plan)
			 VALUES ($1, $2, $3, NOW(), $4, true, 0, $5, 'monthly')
			 RETURNING *`,
			[userId, KIND, GRANTED, until, JSON.stringify({ description: 'Series Pass given by the admin', provider: 'granted', given_by: adminId })]
		);
		await this.syncAccess(userId);
		return res.rows[0];
	}

	/** Admin: end a Pass they gave, now */
	async revokeGrant(userId, { sync = true } = {}) {
		await this.pool.query(
			`UPDATE subscriptions SET status = 'cancelled', current_period_end = LEAST(current_period_end, NOW()), updated_at = CURRENT_TIMESTAMP
			 WHERE user_id = $1 AND subscription_type = $2 AND status = $3`,
			[userId, KIND, GRANTED]
		);
		if (sync) await this.syncAccess(userId);
	}

	/** For the admin page: everyone who has had a membership, newest first */
	async members() {
		const res = await this.pool.query(
			`SELECT DISTINCT ON (s.user_id)
			        s.user_id, u.name, u.email, s.status, s.current_period_end, s.cancel_at_period_end, s.price_cents,
			        COALESCE(s.plan, 'monthly') AS plan,
			        CASE WHEN s.status = 'granted' THEN 'granted' WHEN s.paypal_subscription_id IS NOT NULL THEN 'paypal' ELSE 'stripe' END AS provider,
			        ${ACCESS_SQL} AS has_access, s.created_at
			 FROM subscriptions s JOIN users u ON u.id = s.user_id
			 WHERE s.subscription_type = $1
			 ORDER BY s.user_id, ${ACCESS_SQL} DESC, (s.plan = 'yearly') DESC NULLS LAST, (s.status = 'granted') ASC, s.current_period_end DESC NULLS LAST`,
			[KIND]
		);
		return res.rows.sort((a, b) => Number(b.has_access) - Number(a.has_access) || b.created_at - a.created_at);
	}
}

/** When a lesson came out: its scheduled time, else when it was added */
const releasedAt = (l) => new Date(l.publish_at || l.created_at);

/**
 * Why a lesson is closed to a student (null: open). gate from lessonGate();
 * the lesson needs module_id, publish_at and created_at.
 */
const lessonClosed = (gate, l, now = new Date()) => {
	if (!l) return null;
	if (l.publish_at && new Date(l.publish_at) > now) return 'scheduled';
	if (gate?.open && !gate.open.has(l.module_id)) return 'module';
	if (gate?.cutoff && l.created_at && releasedAt(l) > gate.cutoff) return 'switched';
	return null;
};

module.exports = {
	MembershipStore,
	KIND,
	LIVE,
	normaliseStatus,
	stripePeriod,
	paypalMembershipUser,
	paypalMembershipPlan,
	SWITCHES_PER_YEAR,
	lessonClosed,
	releasedAt,
};
