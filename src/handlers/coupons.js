// handlers/coupons.js
require('dotenv').config();
const { CouponStore } = require('../models/coupon');
const { authenticationToken, requireAdmin } = require('../middleware/auth');
const { listLaunchCodes, setLaunchChannels } = require('../utilis/courseLaunchCode');
const { getGiftOffer } = require('../utilis/newsletterGift');
const {
	lookupStripeCode,
	listStripeCodes,
	discountText,
	createStripeCode,
	retireStripeCode,
} = require('../utilis/stripeCoupons');

/** Stripe's live view of a code, for admin lists; never throws */
const stripeStatus = async (code) => {
	try {
		const found = await lookupStripeCode(code);
		if (!found) return { found: false };
		return { found: true, ...found, discount: discountText(found) };
	} catch (error) {
		console.error(`Stripe lookup failed for ${code}:`, error.message);
		return { error: "Couldn't reach Stripe" };
	}
};

/**
 * Coupon Handlers - All business logic for coupon operations
 */

// ========================
// PUBLIC COUPON HANDLERS
// ========================

/**
 * Get active coupons for dashboard display
 * GET /coupons/active
 */
const getActiveCoupons = async (req, res) => {
	try {
		const store = new CouponStore(req.app.locals.pool);
		const coupons = await store.getActiveCoupons();
		return res.status(200).json(coupons);
	} catch (error) {
		console.error('Get active coupons error:', error);
		return res.status(500).json({ error: 'Failed to retrieve coupons' });
	}
};

/**
 * Validate coupon code for PayPal checkout
 * POST /coupons/validate
 */
const validateCoupon = async (req, res) => {
	try {
		const { code } = req.body;
		
		if (!code || !code.trim()) {
			return res.status(400).json({ 
				valid: false, 
				error: 'Coupon code is required' 
			});
		}

		// Stripe is the source of truth, for PayPal as for card checkout
		let found;
		try {
			found = await lookupStripeCode(code.trim());
		} catch (stripeError) {
			console.error('Validate coupon: Stripe lookup failed:', stripeError.message);
			return res.status(503).json({ valid: false, error: "We couldn't check that code just now. Please try again." });
		}
		if (!found) return res.status(200).json({ valid: false, error: 'Invalid coupon code' });
		if (!found.valid) {
			return res.status(200).json({ valid: false, error: `This coupon is ${found.reason}` });
		}
		return res.status(200).json({
			valid: true,
			percent_off: found.percent_off,
			// cents, as Stripe and every checkout use it
			amount_off: found.amount_off,
			currency: found.currency,
		});
	} catch (error) {
		console.error('Validate coupon error:', error);
		return res.status(500).json({ 
			valid: false, 
			error: 'Failed to validate coupon' 
		});
	}
};

// ========================
// ADMIN COUPON HANDLERS
// ========================

/**
 * Get all coupons (admin only)
 * GET /coupons/admin/all
 */
const getAllCoupons = async (req, res) => {
	try {
		const store = new CouponStore(req.app.locals.pool);
		const coupons = await store.index();
		let live;
		try {
			live = await listStripeCodes();
		} catch (stripeError) {
			console.error('Coupon list: Stripe unreachable:', stripeError.message);
			const offline = { error: "Couldn't reach Stripe" };
			return res.status(200).json(coupons.map((c) => ({ ...c, source: 'site', stripe: offline })));
		}
		const status = (found) => ({ found: true, ...found, discount: discountText(found) });
		const byCode = new Map(live.map((f) => [f.code.toUpperCase(), f]));
		const shown = new Set();
		// Saved on the site: Stripe's view from the list, else look it up
		// (it may be turned off, expired or a coupon id)
		const site = await Promise.all(
			coupons.map(async (c) => {
				const found = byCode.get(String(c.code).toUpperCase());
				if (found) shown.add(found);
				return { ...c, source: 'site', stripe: found ? status(found) : await stripeStatus(c.code) };
			})
		);
		const siteCouponIds = new Set(site.map((c) => c.stripe?.coupon_id).filter(Boolean));
		// Made directly in Stripe
		const stripeOnly = live
			.filter((f) => !shown.has(f) && !(f.promotion_code_id === null && siteCouponIds.has(f.coupon_id)))
			.map((f) => ({
				id: null,
				code: f.code,
				stripe_coupon_id: f.coupon_id,
				percent_off: f.percent_off,
				amount_off: f.amount_off,
				currency: (f.currency || 'usd').toUpperCase(),
				duration: f.duration,
				max_redemptions: f.max_redemptions,
				redeem_by: f.redeem_by,
				created_at: f.created_at,
				source: 'stripe',
				stripe: status(f),
			}));
		const all = [...site, ...stripeOnly].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
		return res.status(200).json(all);
	} catch (error) {
		console.error('Get all coupons error:', error);
		return res.status(500).json({ error: 'Failed to retrieve coupons' });
	}
};

/**
 * Get coupon by ID (admin only)
 * GET /coupons/admin/:id
 */
const getCoupon = async (req, res) => {
	try {
		const { id } = req.params;
		const store = new CouponStore(req.app.locals.pool);
		const coupon = await store.show(id);
		
		if (!coupon) {
			return res.status(404).json({ error: 'Coupon not found' });
		}
		
		return res.status(200).json(coupon);
	} catch (error) {
		console.error('Get coupon error:', error);
		return res.status(500).json({ error: 'Failed to retrieve coupon' });
	}
};

/**
 * Create new coupon (admin only)
 * POST /coupons/admin/create
 */
const createCoupon = async (req, res) => {
	try {
		const store = new CouponStore(req.app.locals.pool);
		const body = req.body || {};
		const code = String(body.code || '').trim().toUpperCase();
		if (!/^[A-Z0-9_-]{3,50}$/.test(code)) {
			return res.status(400).json({ error: 'Use 3 to 50 letters, digits, - or _ for the code' });
		}
		if (await store.findSaved(code)) {
			return res.status(400).json({ error: 'A coupon with this code already exists' });
		}

		// Already in Stripe (made there directly): link it, with Stripe's terms
		const existing = await lookupStripeCode(code);
		if (existing) {
			const coupon = await store.create({
				stripe_coupon_id: existing.coupon_id,
				code,
				percent_off: existing.percent_off,
				amount_off: existing.amount_off,
				currency: (existing.currency || 'usd').toUpperCase(),
				duration: existing.duration,
				max_redemptions: existing.max_redemptions,
				redeem_by: existing.redeem_by,
			});
			return res.status(201).json({ ...coupon, linked: true, stripe: { found: true, ...existing, discount: discountText(existing) } });
		}

		// New: create it in Stripe first. The form takes dollars; Stripe and
		// checkout use cents.
		const amountCents = body.amount_off ? Math.round(Number(body.amount_off) * 100) : null;
		const terms = {
			code,
			percent_off: body.percent_off ? Number(body.percent_off) : null,
			amount_off: body.percent_off ? null : amountCents,
			currency: body.currency || 'USD',
			duration: body.duration,
			duration_in_months: body.duration_in_months || null,
			max_redemptions: body.max_redemptions || null,
			redeem_by: body.redeem_by || null,
		};
		if (!terms.percent_off && !terms.amount_off) {
			return res.status(400).json({ error: 'Enter a percentage or an amount off' });
		}
		let stripeIds;
		try {
			stripeIds = await createStripeCode(terms);
		} catch (stripeError) {
			console.error('Create coupon: Stripe refused:', stripeError.message);
			return res.status(400).json({ error: `Stripe couldn't create it: ${stripeError.message}` });
		}
		try {
			const coupon = await store.create({ ...terms, stripe_coupon_id: stripeIds.coupon_id });
			return res.status(201).json(coupon);
		} catch (dbError) {
			// Don't leave a live code in Stripe that the site doesn't list
			await retireStripeCode({ code, stripe_coupon_id: stripeIds.coupon_id }).catch(() => {});
			throw dbError;
		}
	} catch (error) {
		console.error('Create coupon error:', error);
		if (error.message.includes('Validation error') || error.message.includes('already exists')) {
			return res.status(400).json({ error: error.message });
		}
		return res.status(500).json({ error: 'Failed to create coupon' });
	}
};

/**
 * Update coupon (admin only)
 * PUT /coupons/admin/:id
 */
const updateCoupon = async (req, res) => {
	try {
		// Stripe doesn't allow changing a coupon's discount, limits or expiry
		// once it exists, so neither do we: the list would stop matching
		// what checkout charges
		return res.status(400).json({
			error: "Stripe doesn't allow changing a coupon once it's created. Delete it and create a new one.",
		});
	} catch (error) {
		console.error('Update coupon error:', error);
		if (error.message.includes('Validation error') || error.message.includes('already exists')) {
			return res.status(400).json({ error: error.message });
		}
		return res.status(500).json({ error: 'Failed to update coupon' });
	}
};

/**
 * Delete coupon (admin only)
 * DELETE /coupons/admin/:id
 */
const deleteCoupon = async (req, res) => {
	try {
		const { id } = req.params;
		const store = new CouponStore(req.app.locals.pool);

		const existing = await store.show(id);
		if (!existing) {
			return res.status(404).json({ error: 'Coupon not found' });
		}
		// Stop it working at checkout first; keep it listed if Stripe fails
		try {
			await retireStripeCode(existing);
		} catch (stripeError) {
			console.error('Delete coupon: Stripe failed:', stripeError.message);
			return res.status(502).json({ error: `Stripe couldn't turn the code off, so it wasn't deleted: ${stripeError.message}` });
		}
		const coupon = await store.delete(id);
		
		return res.status(200).json({ message: 'Coupon deleted successfully', coupon });
	} catch (error) {
		console.error('Delete coupon error:', error);
		return res.status(500).json({ error: 'Failed to delete coupon' });
	}
};

/**
 * Turn off a code made directly in Stripe (not saved on the site)
 * DELETE /coupons/admin/stripe-code/:code
 */
const deleteStripeOnlyCode = async (req, res) => {
	try {
		const code = String(req.params.code || '').trim();
		const store = new CouponStore(req.app.locals.pool);
		if (await store.findSaved(code)) {
			return res.status(400).json({ error: 'This code is saved on the site; delete it from its own row' });
		}
		const found = await lookupStripeCode(code);
		if (!found) return res.status(404).json({ error: 'Stripe has no such code' });
		await retireStripeCode({ code: found.code, stripe_coupon_id: found.coupon_id });
		return res.status(200).json({ message: 'Turned off in Stripe' });
	} catch (error) {
		console.error('Delete Stripe code error:', error);
		return res.status(502).json({ error: `Stripe couldn't turn the code off: ${error.message}` });
	}
};

/**
 * Coupon route handler - manages all coupon-related endpoints
 */
// ========================
// SIGN-UP (LAUNCH) CODES
// ========================

/**
 * Course launch codes and where they're emailed, plus whether the
 * newsletter's free ebook is on (the two never go out together)
 * GET /coupons/admin/launch-codes
 */
const getLaunchCodes = async (req, res) => {
	try {
		const pool = req.app.locals.pool;
		const [codes, gift] = await Promise.all([listLaunchCodes(pool), getGiftOffer(pool)]);
		const statuses = await Promise.all(codes.map((c) => stripeStatus(c.code)));
		return res.status(200).json({
			codes: codes.map((c, i) => ({ ...c, stripe: statuses[i] })),
			newsletter_gift_enabled: gift.enabled,
		});
	} catch (error) {
		console.error('Get launch codes error:', error);
		return res.status(500).json({ error: 'Failed to load sign-up codes' });
	}
};

/**
 * Turn a launch code on or off for newsletter / platform sign-ups
 * PUT /coupons/admin/launch-codes/:courseId  { send_to_newsletter?, send_to_platform? }
 */
const updateLaunchCode = async (req, res) => {
	try {
		const courseId = parseInt(req.params.courseId, 10);
		const { send_to_newsletter: newsletter, send_to_platform: platform } = req.body || {};
		const bad = [newsletter, platform].some((v) => v !== undefined && typeof v !== 'boolean');
		if (!Number.isInteger(courseId) || bad || (newsletter === undefined && platform === undefined)) {
			return res.status(400).json({ error: 'Send send_to_newsletter and/or send_to_platform as true or false' });
		}
		const result = await setLaunchChannels(req.app.locals.pool, courseId, { newsletter, platform });
		if (!result) return res.status(404).json({ error: 'That course has no launch code' });
		if (result.error) return res.status(409).json({ error: result.error });
		return getLaunchCodes(req, res);
	} catch (error) {
		console.error('Update launch code error:', error);
		return res.status(500).json({ error: 'Failed to update the sign-up code' });
	}
};

const coupon_route = (app) => {
	// Public routes
	app.get('/coupons/active', getActiveCoupons);
	app.post('/coupons/validate', validateCoupon);
	
	// Admin routes (protected)
	app.get('/coupons/admin/all', authenticationToken, requireAdmin, getAllCoupons);
	// Before /coupons/admin/:id, which would otherwise take "launch-codes" as an id
	app.get('/coupons/admin/launch-codes', authenticationToken, requireAdmin, getLaunchCodes);
	app.put('/coupons/admin/launch-codes/:courseId', authenticationToken, requireAdmin, updateLaunchCode);
	app.get('/coupons/admin/:id', authenticationToken, requireAdmin, getCoupon);
	app.post('/coupons/admin/create', authenticationToken, requireAdmin, createCoupon);
	app.put('/coupons/admin/:id', authenticationToken, requireAdmin, updateCoupon);
	app.delete('/coupons/admin/stripe-code/:code', authenticationToken, requireAdmin, deleteStripeOnlyCode);
	app.delete('/coupons/admin/:id', authenticationToken, requireAdmin, deleteCoupon);
};

module.exports = {
	coupon_route,
	getActiveCoupons,
	validateCoupon,
	getAllCoupons,
	getCoupon,
	createCoupon,
	updateCoupon,
	deleteCoupon
};