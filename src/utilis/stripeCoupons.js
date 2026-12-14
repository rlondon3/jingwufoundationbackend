// utilis/stripeCoupons.js
const Stripe = require('stripe');

/**
 * Stripe is the source of truth for discount codes. Customers type a
 * promotion code ("8METHODS", any case) or a coupon id (case-sensitive);
 * this looks either up live, and creates / retires codes made in Coupon
 * Management. Amounts are in cents, as Stripe uses them.
 */

let client = null;
const getStripe = () => {
	if (!client) client = Stripe(process.env.STRIPE_SECRET_KEY);
	return client;
};

/** Why a code can't be used right now, or null if it can */
const unusableReason = (coupon, promo) => {
	const now = Math.floor(Date.now() / 1000);
	if (promo && !promo.active) return 'turned off in Stripe';
	if (promo?.expires_at && promo.expires_at < now) return 'expired';
	if (promo?.max_redemptions && promo.times_redeemed >= promo.max_redemptions) return 'used up';
	if (coupon.redeem_by && coupon.redeem_by < now) return 'expired';
	if (coupon.max_redemptions && coupon.times_redeemed >= coupon.max_redemptions) return 'used up';
	if (!coupon.valid) return 'no longer valid';
	return null;
};

/**
 * Look a code up in Stripe. Returns null if Stripe has no such code, else
 * { valid, reason, percent_off, amount_off, currency, duration, redeem_by,
 *   max_redemptions, times_redeemed, coupon_id, promotion_code_id }.
 * Throws if Stripe can't be reached (callers decide what that means).
 */
const lookupStripeCode = async (code, stripe = getStripe()) => {
	const value = String(code || '').trim();
	if (!value) return null;

	let promo = null;
	let coupon = null;
	const promos = await stripe.promotionCodes.list({ code: value, limit: 10 });
	// Prefer an active one if a code was reused after being turned off
	promo = promos.data.find((p) => p.active) || promos.data[0] || null;
	if (promo) {
		coupon =
			typeof promo.coupon === 'string' ? await stripe.coupons.retrieve(promo.coupon) : promo.coupon;
	} else {
		try {
			coupon = await stripe.coupons.retrieve(value);
		} catch (error) {
			if (error?.statusCode === 404 || error?.code === 'resource_missing') return null;
			throw error;
		}
	}
	if (!coupon) return null;

	const reason = unusableReason(coupon, promo);
	const expiresAt = Math.min(
		...[promo?.expires_at, coupon.redeem_by].filter(Boolean),
		Infinity
	);
	const maxUses = promo?.max_redemptions || coupon.max_redemptions || null;
	return {
		valid: !reason,
		reason,
		percent_off: coupon.percent_off || null,
		amount_off: coupon.amount_off || null,
		currency: coupon.currency || null,
		duration: coupon.duration,
		redeem_by: Number.isFinite(expiresAt) ? new Date(expiresAt * 1000).toISOString() : null,
		max_redemptions: maxUses,
		times_redeemed: promo ? promo.times_redeemed : coupon.times_redeemed,
		coupon_id: coupon.id,
		promotion_code_id: promo?.id || null,
	};
};

/** "50% off" / "$20 off" from a lookup, or null */
const discountText = (found) => {
	if (!found) return null;
	if (found.percent_off) return `${found.percent_off}% off`;
	if (found.amount_off) {
		const dollars = (found.amount_off / 100).toFixed(2).replace(/\.00$/, '');
		return (found.currency || 'usd').toLowerCase() === 'usd' ? `$${dollars} off` : `${dollars} ${found.currency.toUpperCase()} off`;
	}
	return null;
};

/**
 * Create a coupon and its customer-facing promotion code in Stripe.
 * `amount_off` is in cents. Returns { coupon_id, promotion_code_id }.
 */
const createStripeCode = async (
	{ code, percent_off, amount_off, currency, duration, duration_in_months, max_redemptions, redeem_by },
	stripe = getStripe()
) => {
	const coupon = await stripe.coupons.create({
		name: code,
		duration,
		...(duration === 'repeating' && { duration_in_months }),
		...(percent_off ? { percent_off } : { amount_off, currency: (currency || 'usd').toLowerCase() }),
		...(max_redemptions && { max_redemptions }),
		...(redeem_by && { redeem_by: Math.floor(new Date(redeem_by).getTime() / 1000) }),
	});
	try {
		const promo = await stripe.promotionCodes.create({ coupon: coupon.id, code });
		return { coupon_id: coupon.id, promotion_code_id: promo.id };
	} catch (error) {
		// Don't leave a coupon nobody can type
		await stripe.coupons.del(coupon.id).catch(() => {});
		throw error;
	}
};

/**
 * Retire a code in Stripe: turn off its promotion codes and delete the
 * coupon, so it stops working at checkout. Already-gone is fine.
 */
const retireStripeCode = async ({ code, stripe_coupon_id }, stripe = getStripe()) => {
	const promos = await stripe.promotionCodes.list({ code, limit: 10 });
	// By code, not by the saved coupon id: older rows don't always hold the
	// real Stripe id
	for (const p of promos.data) {
		if (p.active) await stripe.promotionCodes.update(p.id, { active: false });
	}
	if (stripe_coupon_id) {
		await stripe.coupons.del(stripe_coupon_id).catch((error) => {
			if (!(error?.statusCode === 404 || error?.code === 'resource_missing')) throw error;
		});
	}
};

module.exports = { getStripe, lookupStripeCode, discountText, createStripeCode, retireStripeCode };
