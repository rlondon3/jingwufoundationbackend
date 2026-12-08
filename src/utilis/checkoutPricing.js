/**
 * Prices for logged-in course and add-on checkouts. The browser still sends
 * a price (it shows it), but what is charged always comes from the database,
 * and coupons are resolved here rather than trusted from the page.
 */

/** A published course's title and price, or null if it can't be bought. */
const coursePrice = async (pool, courseId) => {
	const res = await pool.query(
		'SELECT title, regular_price, is_published FROM courses WHERE id = $1',
		[courseId]
	);
	const course = res.rows[0];
	if (!course || !course.is_published) return null;
	return { title: course.title, price: Number(course.regular_price) };
};

/** A published, paid resource's title, type and price, or null. */
const resourcePrice = async (pool, resourceId) => {
	const res = await pool.query(
		'SELECT title, type, price, is_published FROM resources WHERE id = $1',
		[resourceId]
	);
	const resource = res.rows[0];
	if (!resource || !resource.is_published || !(Number(resource.price) > 0)) {
		return null;
	}
	return { title: resource.title, type: resource.type, price: Number(resource.price) };
};

/**
 * The valid Stripe coupon behind a code a customer typed: a promotion code
 * ("JINGWU50") or a coupon id, as /stripe/validate-coupon accepts. Null if
 * there is no such coupon or it has expired.
 */
const findCoupon = async (stripe, code) => {
	if (!code) return null;
	try {
		const promos = await stripe.promotionCodes.list({ code, active: true, limit: 1 });
		const coupon = promos.data[0]?.coupon || (await stripe.coupons.retrieve(code));
		return coupon && coupon.valid ? coupon : null;
	} catch {
		return null;
	}
};

/** `price` (dollars) after a Stripe coupon, rounded to cents. */
const applyCoupon = (price, coupon) => {
	if (!coupon) return price;
	let discounted = price;
	if (coupon.percent_off) discounted = price * (1 - coupon.percent_off / 100);
	else if (coupon.amount_off) discounted = Math.max(0, price - coupon.amount_off / 100);
	return Math.round(discounted * 100) / 100;
};

/**
 * Q&A session prices. These are what is charged, whatever the page sends.
 * Change a price here AND in the frontend's BookQAModal (which only displays
 * it). Intensive Mentorship on PayPal bills through the fixed PayPal plan
 * (PAYPAL_INTENSIVE_MENTORSHIP_PLAN_ID), not this number.
 */
const CONSULTATIONS = {
	written_guidance: { name: 'Written Guidance', price: 15 },
	video_review: { name: 'Video Practice Review', price: 29 },
	live_consultation: { name: 'Live Consultation', price: 59 },
	intensive_mentorship: {
		name: 'Intensive Mentorship',
		price: 100,
		subscription: true,
	},
};

/** The name, price and billing of a Q&A session type, or null if unknown. */
const consultationPrice = (appointmentType) =>
	Object.prototype.hasOwnProperty.call(CONSULTATIONS, appointmentType)
		? CONSULTATIONS[appointmentType]
		: null;

module.exports = {
	coursePrice,
	resourcePrice,
	findCoupon,
	applyCoupon,
	CONSULTATIONS,
	consultationPrice,
};
