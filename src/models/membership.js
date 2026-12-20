/**
 * Series membership: one monthly subscription (Stripe or PayPal) that gives
 * access to every published Series.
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

/** The membership's details from a PayPal custom_id, or null if it isn't one */
const paypalMembershipUser = (sub) => {
	try {
		const meta = JSON.parse(sub?.custom_id || '');
		return meta.t === 'sm' && Number.isInteger(Number(meta.u)) ? Number(meta.u) : null;
	} catch {
		return null;
	}
};

const addMonth = (date) => {
	const d = new Date(date);
	d.setMonth(d.getMonth() + 1);
	return d;
};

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

	/** { enabled, price_cents }: members can join only when enabled with a price */
	async settings() {
		const [enabled, price] = await Promise.all([
			this.getSetting('membership_enabled'),
			this.getSetting('membership_price_cents'),
		]);
		const price_cents = Number(price) || 0;
		return { enabled: enabled === 'true', price_cents, available: enabled === 'true' && price_cents > 0 };
	}

	async saveSettings({ enabled, price_cents }) {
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
			 ORDER BY ${ACCESS_SQL} DESC, s.current_period_end DESC NULLS LAST, s.id DESC
			 LIMIT 1`,
			[userId, KIND]
		);
		return res.rows[0] || null;
	}

	async hasAccess(userId) {
		return !!(await this.current(userId))?.has_access;
	}

	/**
	 * Make the user's Series enrollments match their membership: enroll a
	 * member in every published Series (reactivating paused ones), or pause
	 * what the membership granted.
	 */
	async syncAccess(userId) {
		if (await this.hasAccess(userId)) {
			await this.pool.query(
				`INSERT INTO user_courses (user_id, course_id, start_date, progress, is_active, granted_by_membership)
				 SELECT $1, c.id, CURRENT_DATE, 0, true, true
				 FROM courses c
				 WHERE c.is_series AND c.is_published AND NOT COALESCE(c.coming_soon, false)
				 ON CONFLICT (user_id, course_id) DO UPDATE
				   SET is_active = true, updated_at = CURRENT_TIMESTAMP
				   WHERE user_courses.granted_by_membership AND NOT user_courses.is_active`,
				[userId]
			);
			return true;
		}
		await this.pool.query(
			`UPDATE user_courses SET is_active = false, updated_at = CURRENT_TIMESTAMP
			 WHERE user_id = $1 AND granted_by_membership AND is_active`,
			[userId]
		);
		return false;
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
	async record({ userId, provider, providerId, status, periodStart, periodEnd, cancelAtPeriodEnd, priceCents }) {
		// The account was deleted (its memberships were cancelled then): nothing to record
		const exists = await this.pool.query('SELECT 1 FROM users WHERE id = $1', [userId]);
		if (!exists.rowCount) return null;
		const column = provider === 'paypal' ? 'paypal_subscription_id' : 'stripe_subscription_id';
		const res = await this.pool.query(
			`INSERT INTO subscriptions (user_id, ${column}, subscription_type, status, current_period_start,
			                            current_period_end, cancel_at_period_end, price_cents, metadata)
			 VALUES ($1, $2, $3, $4, COALESCE($5, NOW()), COALESCE($6, NOW()), $7, $8, $9)
			 ON CONFLICT (${column}) DO UPDATE SET
			   status = EXCLUDED.status,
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
		});
	}

	/** From a PayPal subscription fetched from PayPal (never from a webhook body) */
	async recordPayPal(sub) {
		const userId = paypalMembershipUser(sub);
		if (!userId) return null;
		const lastPaid = sub.billing_info?.last_payment?.time;
		const next = sub.billing_info?.next_billing_time;
		const status = normaliseStatus(sub.status);
		// PayPal drops next_billing_time when a subscription is cancelled; access
		// then runs to a month after the last payment
		const periodEnd = status === 'active' && next ? new Date(next) : lastPaid ? addMonth(lastPaid) : null;
		return this.record({
			userId,
			provider: 'paypal',
			providerId: sub.id,
			status,
			periodStart: lastPaid ? new Date(lastPaid) : sub.start_time ? new Date(sub.start_time) : null,
			periodEnd,
			cancelAtPeriodEnd: status === 'cancelled',
			priceCents: Math.round(Number(sub.billing_info?.last_payment?.amount?.value || 0) * 100),
		});
	}

	/** Admin: give a member a Monthly Pass until a date (replaces a Pass given before) */
	async grant(userId, until, adminId) {
		const exists = await this.pool.query('SELECT 1 FROM users WHERE id = $1', [userId]);
		if (!exists.rowCount) return null;
		await this.revokeGrant(userId, { sync: false });
		const res = await this.pool.query(
			`INSERT INTO subscriptions (user_id, subscription_type, status, current_period_start, current_period_end,
			                            cancel_at_period_end, price_cents, metadata)
			 VALUES ($1, $2, $3, NOW(), $4, true, 0, $5)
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
			        CASE WHEN s.status = 'granted' THEN 'granted' WHEN s.paypal_subscription_id IS NOT NULL THEN 'paypal' ELSE 'stripe' END AS provider,
			        ${ACCESS_SQL} AS has_access, s.created_at
			 FROM subscriptions s JOIN users u ON u.id = s.user_id
			 WHERE s.subscription_type = $1
			 ORDER BY s.user_id, ${ACCESS_SQL} DESC, s.current_period_end DESC NULLS LAST`,
			[KIND]
		);
		return res.rows.sort((a, b) => Number(b.has_access) - Number(a.has_access) || b.created_at - a.created_at);
	}
}

module.exports = { MembershipStore, KIND, LIVE, normaliseStatus, stripePeriod, paypalMembershipUser };
