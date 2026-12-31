// handlers/stripe.js
require('dotenv').config();
const Stripe = require('stripe');
const {
	StripeCustomerStore,
	StripeSubscriptionStore,
	StripeOrderStore,
} = require('../models/stripe');
const {
	authenticationToken,
	authenticateUserId,
} = require('../middleware/auth');
const { generateResourcePdf, pdfFileName } = require('../utilis/resourcePdf');
const { deliverShopPurchase, emailSchema } = require('./shopPurchases');
const { ShopPurchaseStore } = require('../models/shopPurchase');

const { OrderStore } = require('../models/order');
const { handleStripeMembershipEvent } = require('./membership');
const { stripePeriod } = require('../models/membership');
const { MessageStore } = require('../models/message');
const { ReunionDepositStore } = require('../models/reunionDeposit');
const {
	REUNION_TERMS_VERSION,
	REUNION_TERMS_TEXT,
} = require('../config/reunionTerms');
const OptimizedNeigongAgent = require('../utilis/optimizedAgent');

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const {
	coursePrice,
	resourcePrice,
	consultationPrice,
	applyCoupon,
} = require('../utilis/checkoutPricing');
const { lookupStripeCode } = require('../utilis/stripeCoupons');

/**
 * Handle AI Sifu response for written guidance (async background processing)
 */
async function handleWrittenGuidanceResponse(
	userId,
	questions,
	courseId,
	checkoutSessionId = null
) {
	// Create fresh database pool for this background task
	const { Pool } = require('pg');
	const pool = new Pool({
		connectionString: process.env.DATABASE_URL,
		max: 5, // Smaller pool for background tasks
		idleTimeoutMillis: 30000,
		connectionTimeoutMillis: 5000,
	});
	let client = null;
	try {
		// Use dedicated client for this long-running operation
		client = await pool.connect();

		// Check if we've already processed this session to prevent duplicates
		if (checkoutSessionId) {
			const duplicateCheck = await client.query(
				`
				SELECT m.id FROM messages m
				JOIN conversations c ON m.conversation_id = c.id
				WHERE m.sender_id = (SELECT id FROM users WHERE is_admin = true LIMIT 1)
				AND (c.user1_id = $1 OR c.user2_id = $1)
				AND m.text LIKE '%Thank you for your written guidance questions%'
				AND m.sent_at > NOW() - INTERVAL '1 hour'
				AND m.text LIKE '%' || $2 || '%'
				LIMIT 1
			`,
				[userId, checkoutSessionId.slice(-8)]
			); // Use last 8 chars of session ID as marker

			if (duplicateCheck.rows.length > 0) {
				return;
			}
		}

		// Get admin user ID
		const adminQuery = await client.query(
			'SELECT id FROM users WHERE is_admin = true LIMIT 1'
		);
		if (adminQuery.rows.length === 0) {
			console.error('No admin user found for AI Sifu responses');
			return;
		}
		const adminId = adminQuery.rows[0].id;

		// Release connection before AI call (which takes time)
		client.release();
		client = null;

		// Create separate database pool ONLY for AI operations (completely isolated from main app)
		const { Pool: AIPool } = require('pg');
		const aiPool = new AIPool({
			connectionString: process.env.DATABASE_URL,
			max: 2, // Very small pool just for AI - won't interfere with main app
			idleTimeoutMillis: 10000,
			connectionTimeoutMillis: 5000,
		});

		let aiResponse;
		try {
			// Create optimized AI agent with its own isolated pool
			const agent = new OptimizedNeigongAgent(aiPool);

			// Generate professional admin response (now lightweight & fast!)
			aiResponse = await agent.handleQuery(questions, courseId);
		} finally {
			// Always close the AI-specific pool when done
			try {
				await aiPool.end();
			} catch (poolError) {
				console.error('Error closing AI pool:', poolError);
			}
		}

		// Format as professional admin message (email-style with proper formatting)
		const sessionRef = checkoutSessionId
			? ` [Ref: ${checkoutSessionId.slice(-8)}]`
			: '';
		const responseMessage = `Dear Student,

Thank you for your written guidance questions. I have carefully reviewed your inquiry and am pleased to provide you with the following detailed response:

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

${aiResponse.response}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

I hope this guidance helps you in your martial arts journey. If you need further clarification or wish to discuss these concepts in real-time, please consider booking a Live Consultation for more personalized instruction.

Wishing you continued progress in your training,

The Jing Wu Method Team${sessionRef}
📧 Contact us anytime for additional support
🥋 Your martial arts mastery is our mission`;

		// Wait 10 minutes before sending the message (10 * 60 * 1000 = 600,000ms)
		setTimeout(async () => {
			// Create fresh pool for delayed message sending
			const { Pool: DelayedPool } = require('pg');
			const delayedPool = new DelayedPool({
				connectionString: process.env.DATABASE_URL,
				max: 5,
				idleTimeoutMillis: 30000,
				connectionTimeoutMillis: 5000,
			});

			try {
				// Send via messaging system (not AI Sifu history)
				const messageStore = new MessageStore(delayedPool);
				const message = await messageStore.sendMessage(
					adminId,
					userId,
					responseMessage,
					null,
					null,
					'automated'
				);

				// Update booking status from 'scheduled' to 'completed' AFTER message is sent
				try {
					const { BookingsStore } = require('../models/booking');
					const bookingsStore = new BookingsStore(delayedPool);

					// Find the most recent written guidance booking for this user that is still scheduled
					const bookingQuery = await delayedPool.query(
						`
						SELECT id FROM bookings 
						WHERE user_id = $1 
						AND appointment_type = 'written_guidance' 
						AND status = 'scheduled'
						ORDER BY created_at DESC 
						LIMIT 1
					`,
						[userId]
					);

					if (bookingQuery.rows.length > 0) {
						const bookingId = bookingQuery.rows[0].id;
						await bookingsStore.updateBookingStatus(bookingId, 'completed');
					} else {
					}
				} catch (bookingError) {
					console.error(
						`Error updating booking status for user ${userId}:`,
						bookingError
					);
				}
			} catch (messageError) {
				console.error(
					`Error sending delayed written guidance response to user ${userId}:`,
					messageError
				);
			} finally {
				// Always close the delayed pool
				try {
					await delayedPool.end();
				} catch (poolError) {
					console.error('Error closing delayed pool:', poolError);
				}
			}
		}, 10 * 60 * 1000); // 10 minutes delay

		// Note: Booking status will be updated to 'completed' after the 10-minute delay when message is sent
	} catch (error) {
		console.error('Error handling written guidance AI response:', error);
		console.error('Error details:', error.message);
		// Don't throw - this is background processing
	} finally {
		// Ensure connection is released if still held
		if (client) {
			client.release();
		}
		// Close the dedicated pool for this background task
		try {
			await pool.end();
		} catch (poolError) {
			console.error('Error closing background task pool:', poolError);
		}
	}
}

/**
 * Stripe Handlers - All business logic for Stripe operations
 */

/**
 * Create Q&A checkout session
 * POST /stripe/create-qa-checkout-session
 */
const createQACheckout = async (req, res) => {
	try {
		const {
			appointment_type,
			full_name,
			email,
			phone_number,
			start_time,
			end_time,
			notes,
			user_id,
			course_id,
		} = req.body;

		if (!appointment_type || !full_name || !email) {
			return res.status(400).json({ error: 'Missing required parameters' });
		}

		// Name, price and billing come from our price list, never the page
		const session_type = consultationPrice(appointment_type);
		if (!session_type) {
			return res.status(400).json({ error: 'Unknown session type' });
		}
		const { name: session_name, price } = session_type;
		const is_subscription = session_type.subscription === true;

		// Initialize stores
		const customerStore = new StripeCustomerStore(req.app.locals.pool);

		// Find or create Stripe customer
		let stripeCustomer = await customerStore.findByUserId(user_id);
		let customerId;

		if (!stripeCustomer) {
			// Create new Stripe customer
			const customer = await stripe.customers.create({
				email: email,
				name: full_name,
				metadata: { userId: user_id?.toString() || 'guest' },
			});

			// Save to database if user_id exists
			if (user_id) {
				stripeCustomer = await customerStore.create({
					userId: user_id,
					customerId: customer.id,
				});
			}

			customerId = customer.id;
		} else {
			customerId = stripeCustomer.customer_id;
		}

		// Create line items based on appointment type
		let lineItems;
		const mode = is_subscription ? 'subscription' : 'payment';

		if (is_subscription) {
			// For intensive mentorship subscription
			lineItems = [
				{
					price_data: {
						currency: 'usd',
						product_data: {
							name: session_name,
							description:
								'Monthly subscription • Weekly 20-min calls • 3 questions/week • Advanced training',
							metadata: {
								appointment_type: appointment_type,
								is_qa_booking: 'true',
							},
						},
						unit_amount: Math.round(price * 100), // Convert to cents
						recurring: {
							interval: 'month',
						},
					},
					quantity: 1,
				},
			];
		} else {
			// For one-time Q&A sessions
			let description;
			switch (appointment_type) {
				case 'written_guidance':
					description =
						'Submit up to 5 written questions • 72-hour written response';
					break;
				case 'video_review':
					description =
						'Submit practice video + 3 questions • Video response within 72hrs';
					break;
				case 'live_consultation':
					description = '20-minute scheduled Zoom call';
					break;
				default:
					description = `${session_name} session`;
			}

			lineItems = [
				{
					price_data: {
						currency: 'usd',
						product_data: {
							name: session_name,
							description: description,
							metadata: {
								appointment_type: appointment_type,
								is_qa_booking: 'true',
							},
						},
						unit_amount: Math.round(price * 100), // Convert to cents
					},
					quantity: 1,
				},
			];
		}

		// Create appropriate success/cancel URLs based on appointment type
		let success_url, cancel_url;
		const courseParam = course_id ? `&course_id=${course_id}` : '';

		if (is_subscription && appointment_type === 'intensive_mentorship') {
			// Intensive mentorship subscription
			success_url = `${process.env.FRONTEND_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}&intensive_mentorship_subscription=true${courseParam}`;
			cancel_url = `${process.env.FRONTEND_URL}/payment/failed?intensive_mentorship_subscription=true&reason=cancelled${courseParam}`;
		} else {
			// Regular Q&A consultations
			success_url = `${process.env.FRONTEND_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}&qa_consultation=${appointment_type}${courseParam}`;
			cancel_url = `${process.env.FRONTEND_URL}/payment/failed?qa_consultation=${appointment_type}&reason=cancelled${courseParam}`;
		}

		// Create checkout session
		const session = await stripe.checkout.sessions.create({
			customer: customerId,
			payment_method_types: ['card'],
			line_items: lineItems,
			mode: mode,
			success_url: success_url,
			cancel_url: cancel_url,
			metadata: {
				appointment_type: appointment_type,
				full_name: full_name,
				email: email,
				phone_number: phone_number || '',
				start_time: start_time,
				end_time: end_time,
				notes: notes || '',
				user_id: user_id?.toString() || '',
				course_id: course_id?.toString() || '',
				is_qa_booking: 'true',
				is_subscription: is_subscription ? 'true' : 'false',
			},
		});

		// Create consultation order for all Q&A sessions (including subscriptions)
		let order = null;
		if (user_id) {
			const { OrderStore } = require('../models/order');
			const orderStore = new OrderStore(req.app.locals.pool);

			try {
				order = await orderStore.createConsultationOrder({
					user_id: user_id,
					course_id: course_id,
					add_on_price: price,
					item_name: session_name,
					order_status: 'pending',
					payment_method: 'stripe',
					stripe_checkout_session_id: session.id,
					notes: `Q&A Consultation: ${appointment_type}`,
				});
			} catch (orderError) {
				console.error('Failed to create consultation order:', orderError);
				// Continue with checkout session creation even if order creation fails
			}
		}

		res.json({
			sessionId: session.id,
			url: session.url,
			orderId: order?.id || null,
		});
	} catch (error) {
		console.error('Q&A Checkout error:', error);
		res.status(500).json({ error: 'Failed to create checkout session' });
	}
};

/**
 * Validate coupon code
 * POST /stripe/validate-coupon
 */
const validateCoupon = async (req, res) => {
	try {
		const { coupon_code } = req.body;

		if (!coupon_code) {
			return res.status(400).json({ error: 'Coupon code is required' });
		}

		try {
			// First try to find promotion code (customer-facing codes like "JINGWU50")
			const promotionCodes = await stripe.promotionCodes.list({
				code: coupon_code,
				active: true,
				limit: 1,
			});

			let coupon;
			let promotionCodeId;

			if (promotionCodes.data.length > 0) {
				// Found promotion code, get the associated coupon
				const promotionCode = promotionCodes.data[0];
				promotionCodeId = promotionCode.id;
				coupon = promotionCode.coupon;
			} else {
				// Fallback: try as direct coupon ID
				coupon = await stripe.coupons.retrieve(coupon_code);
			}

			if (!coupon || !coupon.valid) {
				return res.status(400).json({
					valid: false,
					error: 'Invalid or expired coupon code',
				});
			}

			// Return coupon details for frontend display
			const couponData = {
				valid: true,
				id: coupon_code, // Return the original code the user entered
				coupon_id: coupon.id, // Actual Stripe coupon ID
				promotion_code_id: promotionCodeId, // Stripe promotion code ID if applicable
				name: coupon.name,
				percent_off: coupon.percent_off,
				amount_off: coupon.amount_off,
				currency: coupon.currency,
				duration: coupon.duration,
				duration_in_months: coupon.duration_in_months,
				max_redemptions: coupon.max_redemptions,
				times_redeemed: coupon.times_redeemed,
				created: coupon.created,
				redeem_by: coupon.redeem_by,
			};

			return res.status(200).json(couponData);
		} catch (error) {
			console.error('Coupon validation error:', error);
			return res.status(400).json({
				valid: false,
				error: 'Invalid coupon code',
			});
		}
	} catch (error) {
		console.error('Validate coupon error:', error);
		return res.status(500).json({ error: 'Failed to validate coupon' });
	}
};

/**
 * Create checkout session
 * POST /stripe/create-checkout
 */
const createCheckout = async (req, res) => {
	try {
		const {
			price_id,
			success_url,
			cancel_url,
			mode,
			course_id,
			course_price,
			resource_id,
			resource_price,
			ai_sifu_subscription,
			ai_sifu_price,
			qa_consultation,
			qa_consultation_type,
			qa_booking_data,
			coupon_code,
		} = req.body;
		const userId = req.user.id;

		if (!userId) {
			return res.status(400).json({ error: 'User ID not found in token' });
		}

		if (!success_url || !cancel_url || !mode) {
			return res.status(400).json({ error: 'Missing required parameters' });
		}

		if (!['payment', 'subscription'].includes(mode)) {
			return res.status(400).json({ error: 'Invalid mode' });
		}

		// For purchases, we need either a price_id, course_id + course_price, resource_id + resource_price, ai_sifu_subscription + ai_sifu_price, or qa_consultation + qa_consultation_price
		if (
			mode === 'payment' &&
			!price_id &&
			(!course_id || !course_price) &&
			(!resource_id || !resource_price) &&
			!ai_sifu_subscription &&
			!qa_consultation
		) {
			return res.status(400).json({
				error:
					'For purchases, provide either price_id, course_id + course_price, resource_id + resource_price, ai_sifu_subscription + ai_sifu_price, or qa_consultation + qa_consultation_price',
			});
		}

		// A Stripe price chosen by the page would charge its amount for whatever
		// course or ebook the page names: the site never sends one
		if (price_id) {
			return res.status(400).json({ error: 'Choose what to buy from the site' });
		}

		// Charge the database price, never the one the page sent. Only
		// published courses (not drafts or Coming soon) and published, paid
		// resources can be bought.
		const pool = req.app.locals.pool;
		const course = course_price ? await coursePrice(pool, course_id) : null;
		if (course_price && !course) {
			return res
				.status(400)
				.json({ error: 'This course is not available for purchase yet' });
		}
		const resource =
			!course_price && resource_price ? await resourcePrice(pool, resource_id) : null;
		if (!course_price && resource_price && !resource) {
			return res.status(400).json({ error: 'This resource is not available for purchase' });
		}

		// For AI Sifu subscriptions, we need ai_sifu_price
		if (mode === 'subscription' && ai_sifu_subscription && !ai_sifu_price) {
			return res.status(400).json({
				error: 'For AI Sifu subscriptions, ai_sifu_price is required',
			});
		}

		// Q&A sessions are charged from our price list, never the page
		const qaSession = qa_consultation
			? consultationPrice(qa_consultation_type)
			: null;
		if (qa_consultation && !qaSession) {
			return res.status(400).json({ error: 'Unknown session type' });
		}
		const qa_consultation_price = qaSession?.price;
		const qa_session_name = qaSession?.name;

		// Initialize stores
		const customerStore = new StripeCustomerStore(req.app.locals.pool);

		// Find or create Stripe customer
		let stripeCustomer = await customerStore.findByUserId(userId);
		let customerId;

		if (!stripeCustomer) {
			// Create new Stripe customer
			const customer = await stripe.customers.create({
				email: req.user.email,
				metadata: { userId: userId.toString() },
			});

			// Save to database
			stripeCustomer = await customerStore.create({
				userId,
				customerId: customer.id,
			});

			customerId = customer.id;
		} else {
			customerId = stripeCustomer.customer_id;
		}

		let lineItems;

		if (price_id) {
			// Use existing Stripe price
			lineItems = [
				{
					price: price_id,
					quantity: 1,
				},
			];
		} else if (course_price) {
			// Get course details for better product naming
			let courseName = `Course ${course_id}`;
			try {
				const courseQuery = await req.app.locals.pool.query(
					'SELECT title FROM courses WHERE id = $1',
					[course_id]
				);
				if (courseQuery.rows.length > 0) {
					courseName = courseQuery.rows[0].title;
				}
			} catch (error) {
				console.error('Error fetching course title:', error);
				// Continue with default name
			}

			// Create dynamic price for course
			lineItems = [
				{
					price_data: {
						currency: 'usd',
						product_data: {
							name: courseName,
							description: `Access to ${courseName} course content`,
							metadata: {
								course_id: course_id.toString(),
							},
						},
						unit_amount: Math.round(course.price * 100), // Convert to cents; coupons apply as Stripe discounts
					},
					quantity: 1,
				},
			];
		} else if (resource_price) {
			// Get resource details for better product naming
			let resourceName = `Resource ${resource_id}`;
			let resourceType = 'resource';
			try {
				const resourceQuery = await req.app.locals.pool.query(
					'SELECT title, type FROM resources WHERE id = $1',
					[resource_id]
				);
				if (resourceQuery.rows.length > 0) {
					resourceName = resourceQuery.rows[0].title;
					resourceType = resourceQuery.rows[0].type;
				}
			} catch (error) {
				console.error('Error fetching resource title:', error);
				// Continue with default name
			}

			// Create dynamic price for resource add-on
			lineItems = [
				{
					price_data: {
						currency: 'usd',
						product_data: {
							name: resourceName,
							description: `Access to ${resourceName} ${
								resourceType === 'manual' ? 'manual' : resourceType
							} content`,
							metadata: {
								resource_id: resource_id.toString(),
							},
						},
						unit_amount: Math.round(resource.price * 100), // Convert to cents
					},
					quantity: 1,
				},
			];
		} else if (ai_sifu_subscription && ai_sifu_price) {
			// Create dynamic price for AI Sifu subscription
			lineItems = [
				{
					price_data: {
						currency: 'usd',
						product_data: {
							name: 'AI Sifu Monthly Subscription',
							description:
								'Get unlimited access to your personal AI martial arts guide with 12 questions monthly',
							metadata: {
								is_ai_sifu_subscription: 'true',
							},
						},
						unit_amount: Math.round(ai_sifu_price * 100), // Convert to cents
						recurring: {
							interval: 'month',
						},
					},
					quantity: 1,
				},
			];
		} else if (qa_consultation && qa_consultation_price) {
			// Create dynamic price for Q&A consultation
			let description;
			switch (qa_consultation_type) {
				case 'written_guidance':
					description =
						'Submit up to 5 written questions • 72-hour written response';
					break;
				case 'video_review':
					description =
						'Submit practice video + 3 questions • Video response within 72hrs';
					break;
				case 'live_consultation':
					description = '20-minute scheduled Zoom call';
					break;
				case 'intensive_mentorship':
					description =
						'Monthly subscription • Weekly 20-min calls • 3 questions/week • Advanced training';
					break;
				default:
					description = `${qa_session_name} consultation`;
			}

			const priceData = {
				currency: 'usd',
				product_data: {
					name: qa_session_name,
					description: description,
					metadata: {
						is_qa_consultation: 'true',
						qa_consultation_type: qa_consultation_type,
					},
				},
				unit_amount: Math.round(qa_consultation_price * 100), // Convert to cents
			};

			// Add recurring for intensive mentorship subscription
			if (qa_consultation_type === 'intensive_mentorship') {
				priceData.recurring = {
					interval: 'month',
				};
			}

			lineItems = [
				{
					price_data: priceData,
					quantity: 1,
				},
			];
		}

		// Validate coupon code if provided
		let discounts = [];
		if (coupon_code) {
			try {
				// First try to find promotion code (customer-facing codes like "JINGWU50")
				const promotionCodes = await stripe.promotionCodes.list({
					code: coupon_code,
					active: true,
					limit: 1,
				});

				if (promotionCodes.data.length > 0) {
					// Found promotion code - use promotion_code in discounts
					const promotionCode = promotionCodes.data[0];
					discounts = [{ promotion_code: promotionCode.id }];
				} else {
					// Fallback: try as direct coupon ID
					const coupon = await stripe.coupons.retrieve(coupon_code);
					if (coupon && coupon.valid) {
						discounts = [{ coupon: coupon_code }];
					} else {
						return res
							.status(400)
							.json({ error: 'Invalid or expired coupon code' });
					}
				}
			} catch (error) {
				console.error('Coupon validation error:', error);
				return res.status(400).json({ error: 'Invalid coupon code' });
			}
		}

		// Create checkout session
		const sessionData = {
			customer: customerId,
			payment_method_types: ['card'],
			line_items: lineItems,
			mode,
			success_url,
			cancel_url,
			metadata: {
				course_id: course_id?.toString() || '',
				resource_id: resource_id?.toString() || '',
				user_id: userId.toString(),
				is_ai_sifu_subscription: ai_sifu_subscription ? 'true' : 'false',
				is_qa_consultation: qa_consultation ? 'true' : 'false',
				qa_consultation_type: qa_consultation_type || '',
				qa_booking_data: qa_booking_data ? JSON.stringify(qa_booking_data) : '',
				coupon_code: coupon_code || '',
			},
		};

		// Add discounts if coupon is valid
		if (discounts.length > 0) {
			sessionData.discounts = discounts;
		}

		const session = await stripe.checkout.sessions.create(sessionData);

		let order = null;

		// Only create orders for course/resource/consultation purchases, not AI Sifu subscriptions
		if (!ai_sifu_subscription) {
			const orderStore = new OrderStore(req.app.locals.pool);

			if (qa_consultation) {
				// Create consultation order (Q&A add-on)
				order = await orderStore.createConsultationOrder({
					user_id: userId,
					course_id: course_id,
					add_on_price: qa_consultation_price,
					item_name: qa_session_name,
					order_status: 'pending',
					payment_method: 'stripe',
					stripe_checkout_session_id: session.id,
					notes: `Q&A Consultation: ${qa_consultation_type}`,
				});
			} else if (resource_id) {
				// Create add-on order for resource (linked to course)
				order = await orderStore.createAddOnOrder({
					user_id: userId,
					course_id: null, // publications aren't tied to a course
					resource_id: resource_id,
					order_status: 'pending',
					payment_method: 'stripe',
					stripe_checkout_session_id: session.id,
				});
			} else {
				// Create regular course order
				order = await orderStore.create({
					user_id: userId,
					course_id: course_id,
					order_status: 'pending',
					payment_method: 'stripe',
					stripe_checkout_session_id: session.id,
				});
			}
		}

		res.json({
			sessionId: session.id,
			url: session.url,
			orderId: order?.id || null,
		});
	} catch (error) {
		console.error('Checkout error:', error);
		res.status(500).json({ error: 'Failed to create checkout session' });
	}
};

/**
 * Create public shop checkout session (no auth required)
 * POST /stripe/create-shop-checkout
 */
const createShopCheckout = async (req, res) => {
	try {
		const {
			resource_id,
			success_url,
			cancel_url,
			mode = 'payment',
			buyer_email,
			newsletter_opt_in,
			coupon_code,
		} = req.body;

		if (!resource_id || !success_url || !cancel_url) {
			return res.status(400).json({ error: 'Missing required parameters' });
		}

		// Charge the database price, never the one the page sent
		const resource = await resourcePrice(req.app.locals.pool, resource_id);
		if (!resource) {
			return res
				.status(400)
				.json({ error: 'This publication is not available for purchase' });
		}
		const resource_price = resource.price;

		// A discount code (e.g. a reader's thank-you code), checked with Stripe
		let discount = null;
		const code = String(coupon_code || '').trim();
		if (code) {
			const found = await lookupStripeCode(code, stripe).catch(() => null);
			if (!found?.valid) {
				return res.status(400).json({ error: 'That discount code is not valid or has expired' });
			}
			discount = found;
		}
		const amountDue = applyCoupon(resource_price, discount);

		// Where we email their copy (optional for older clients)
		const { value: buyerEmail, error: emailError } = emailSchema
			.allow('', null)
			.validate(buyer_email);
		if (emailError) {
			return res.status(400).json({ error: 'Enter a valid email address' });
		}

		// Create dynamic price for the resource
		const priceData = {
			currency: 'usd',
			product_data: {
				name: `Resource #${resource_id}`,
				metadata: {
					resource_id: resource_id.toString(),
					course_id: '99999', // Special shop identifier
				},
			},
			unit_amount: Math.round(resource_price * 100), // Convert to cents
		};

		// Create temporary customer for shop purchase
		const customer = await stripe.customers.create({
			...(buyerEmail && { email: buyerEmail }),
			metadata: {
				is_shop_customer: 'true',
				resource_id: resource_id.toString(),
			},
		});

		// Create checkout session with direct download redirect
		const session = await stripe.checkout.sessions.create({
			payment_method_types: ['card'],
			line_items: [
				{
					price_data: priceData,
					quantity: 1,
				},
			],
			mode: mode,
			success_url: success_url,
			cancel_url: cancel_url,
			customer: customer.id,
			...(discount && {
				discounts: [
					discount.promotion_code_id
						? { promotion_code: discount.promotion_code_id }
						: { coupon: discount.coupon_id },
				],
			}),
			metadata: {
				resource_id: resource_id.toString(),
				course_id: '99999',
				is_shop_purchase: 'true',
				...(discount && { coupon_code: code.toUpperCase() }),
			},
		});

		// Store order record in stripe_orders table
		const stripeOrderStore = new StripeOrderStore(req.app.locals.pool);
		await stripeOrderStore.create({
			checkoutSessionId: session.id,
			paymentIntentId: null,
			customerId: customer.id,
			amountSubtotal: Math.round(resource_price * 100),
			amountTotal: Math.round(amountDue * 100),
			currency: 'usd',
			paymentStatus: 'pending',
			status: 'pending',
			resourceId: parseInt(resource_id),
			buyerEmail: buyerEmail || null,
			newsletterOptIn: Boolean(buyerEmail) && newsletter_opt_in === true,
		});

		return res.status(200).json({
			sessionId: session.id,
			url: session.url,
			orderId: null,
		});
	} catch (error) {
		console.error('Shop checkout error:', error);
		res.status(500).json({ error: 'Failed to create shop checkout session' });
	}
};

/**
 * Minimum class fee in USD. The class fee is "pay what you can" (rates vary by
 * student), so this only guards against $0 / negative / tampered amounts.
 */
const MIN_CLASS_FEE_USD = 1;

/**
 * Create public class fee checkout session (no auth required).
 * Students choose their own amount; enrollment is reconciled by email in the webhook.
 * POST /stripe/create-class-checkout
 */
const createClassCheckout = async (req, res) => {
	try {
		const {
			class_id,
			amount,
			student_name,
			student_email,
			success_url,
			cancel_url,
		} = req.body;

		if (
			!class_id ||
			amount == null ||
			!student_email ||
			!success_url ||
			!cancel_url
		) {
			return res.status(400).json({ error: 'Missing required parameters' });
		}

		const feeAmount = Number(amount);
		if (!Number.isFinite(feeAmount) || feeAmount < MIN_CLASS_FEE_USD) {
			return res
				.status(400)
				.json({ error: `Amount must be at least $${MIN_CLASS_FEE_USD}` });
		}

		// Look up the class name for a friendly line-item label (best-effort)
		let className = `Class #${class_id}`;
		try {
			const classQuery = await req.app.locals.pool.query(
				'SELECT class_name FROM classes WHERE id = $1',
				[class_id]
			);
			if (classQuery.rows.length > 0) {
				className = classQuery.rows[0].class_name;
			}
		} catch (error) {
			console.error('Error fetching class name:', error);
		}

		// Dynamic price so the student-chosen amount is charged
		const priceData = {
			currency: 'usd',
			product_data: {
				name: `Class Fee - ${className}`,
				metadata: { class_id: class_id.toString() },
			},
			unit_amount: Math.round(feeAmount * 100), // Convert to cents
		};

		// Temporary customer for the guest class-fee purchase
		const customer = await stripe.customers.create({
			email: student_email,
			metadata: {
				is_class_customer: 'true',
				class_id: class_id.toString(),
			},
		});

		const session = await stripe.checkout.sessions.create({
			payment_method_types: ['card'],
			line_items: [
				{
					price_data: priceData,
					quantity: 1,
				},
			],
			mode: 'payment',
			success_url: success_url,
			cancel_url: cancel_url,
			customer: customer.id,
			metadata: {
				is_class_purchase: 'true',
				class_id: class_id.toString(),
				student_name: student_name || '',
				student_email: student_email,
			},
		});

		// Store a pending order record; the webhook marks it completed
		const stripeOrderStore = new StripeOrderStore(req.app.locals.pool);
		await stripeOrderStore.create({
			checkoutSessionId: session.id,
			paymentIntentId: null,
			customerId: customer.id,
			amountSubtotal: Math.round(feeAmount * 100),
			amountTotal: Math.round(feeAmount * 100),
			currency: 'usd',
			paymentStatus: 'pending',
			status: 'pending',
		});

		return res.status(200).json({
			sessionId: session.id,
			url: session.url,
			orderId: null,
		});
	} catch (error) {
		console.error('Class checkout error:', error);
		res.status(500).json({ error: 'Failed to create class checkout session' });
	}
};

/**
 * Jing Wu Foundation Reunion (Beijing 2027) deposit.
 * Stripe charges the saved $600 price on product prod_UzMmHaxMsl5IXp so the
 * charge is tied to that product for reporting. REUNION_DEPOSIT_USD is used only
 * for our own order record + the PayPal value (PayPal has no price object).
 */
// The default is the live price; set STRIPE_REUNION_PRICE_ID to a test-mode
// price to exercise this flow locally (a live price id is not resolvable with a
// test key, so checkout fails outright without it).
const REUNION_DEPOSIT_PRICE_ID =
	process.env.STRIPE_REUNION_PRICE_ID || 'price_1TzO31B8nUXBSOoDAI4y44em';
const REUNION_DEPOSIT_USD = 600;

/**
 * The product behind the deposit price, needed to tell whether a product-scoped
 * coupon covers it. The price id is fixed for the life of the process, so the
 * lookup is made once and reused; a failure is not cached.
 */
let reunionProductIdPromise = null;
const getReunionProductId = () => {
	if (!reunionProductIdPromise) {
		reunionProductIdPromise = stripe.prices
			.retrieve(REUNION_DEPOSIT_PRICE_ID)
			.then((price) =>
				typeof price.product === 'string' ? price.product : price.product?.id
			)
			.catch((error) => {
				reunionProductIdPromise = null;
				throw error;
			});
	}
	return reunionProductIdPromise;
};

/**
 * Resolve a code the payer typed into a Stripe discount for the reunion deposit.
 *
 * Three forms are accepted, because what gets handed out may be either the
 * customer-facing code or the promotion code id itself:
 *   "EARLYBIRD"                       -> promotion code looked up by code
 *   "promo_1UCZc1B8nUXBSOoDUv1BTGtl"  -> promotion code retrieved by id
 *   "reunion-100-off"                 -> a bare coupon id
 *
 * Returns { promotionCode, coupon } or null when the code does not resolve to
 * something currently redeemable. The caller decides how to report a null.
 */
const resolveReunionCoupon = async (couponCode) => {
	const code = String(couponCode || '').trim();
	if (!code) return null;

	let promotionCode = null;
	let coupon = null;

	if (code.startsWith('promo_')) {
		try {
			promotionCode = await stripe.promotionCodes.retrieve(code);
		} catch (error) {
			return null;
		}
	} else {
		const promotionCodes = await stripe.promotionCodes.list({
			code,
			active: true,
			limit: 1,
		});
		if (promotionCodes.data.length > 0) {
			promotionCode = promotionCodes.data[0];
		}
	}

	if (promotionCode) {
		// Retrieving by id does not filter on active the way list() does, so the
		// redeemability checks have to be made here rather than assumed.
		if (!promotionCode.active) return null;
		if (promotionCode.expires_at && promotionCode.expires_at * 1000 < Date.now()) {
			return null;
		}
		if (
			promotionCode.max_redemptions != null &&
			promotionCode.times_redeemed >= promotionCode.max_redemptions
		) {
			return null;
		}
		// A minimum-order restriction the deposit cannot meet would be rejected by
		// Checkout anyway; catching it here gives the payer the error up front.
		const minimumAmount = promotionCode.restrictions?.minimum_amount;
		if (minimumAmount && REUNION_DEPOSIT_USD * 100 < minimumAmount) return null;

		coupon = promotionCode.coupon;
	} else {
		try {
			coupon = await stripe.coupons.retrieve(code);
		} catch (error) {
			return null;
		}
	}

	if (!coupon || !coupon.valid) return null;
	// An amount-off coupon in another currency cannot be applied to a USD deposit.
	if (coupon.amount_off && coupon.currency && coupon.currency !== 'usd') return null;

	// A coupon scoped to particular products is rejected by Checkout if none of
	// them is on the session. Catching it here turns a 500 at session creation
	// into the ordinary "this code doesn't apply" message.
	const appliesToProducts = coupon.applies_to?.products;
	if (appliesToProducts && appliesToProducts.length > 0) {
		const reunionProductId = await getReunionProductId();
		if (!appliesToProducts.includes(reunionProductId)) return null;
	}

	return { promotionCode, coupon };
};

/** Deposit total in cents once a resolved coupon is applied, floored at zero. */
const applyCouponToCents = (amountCents, coupon) => {
	if (coupon.percent_off) {
		return Math.max(
			0,
			Math.round(amountCents * (1 - coupon.percent_off / 100))
		);
	}
	if (coupon.amount_off) {
		return Math.max(0, amountCents - coupon.amount_off);
	}
	return amountCents;
};

/**
 * Validate a reunion deposit coupon and quote the discounted total.
 * Public, because the reunion deposit is a guest flow — unlike
 * /stripe/validate-coupon, which sits behind authentication.
 * POST /stripe/validate-reunion-coupon
 */
const validateReunionCoupon = async (req, res) => {
	try {
		const { coupon_code } = req.body;

		if (!coupon_code) {
			return res
				.status(400)
				.json({ valid: false, error: 'Coupon code is required' });
		}

		const resolved = await resolveReunionCoupon(coupon_code);

		// A code that does not resolve is a normal outcome of someone typing, not
		// a request error, so it comes back 200 with valid: false.
		if (!resolved) {
			return res
				.status(200)
				.json({ valid: false, error: 'Invalid or expired coupon code' });
		}

		const { promotionCode, coupon } = resolved;
		const originalCents = REUNION_DEPOSIT_USD * 100;
		const finalCents = applyCouponToCents(originalCents, coupon);

		return res.status(200).json({
			valid: true,
			// Echo the customer-facing code so the UI shows what was matched, which
			// may differ from the promo_… id the payer pasted in.
			code: promotionCode ? promotionCode.code : coupon.id,
			name: coupon.name || null,
			percent_off: coupon.percent_off,
			amount_off: coupon.amount_off,
			original_usd: originalCents / 100,
			discount_usd: (originalCents - finalCents) / 100,
			final_usd: finalCents / 100,
		});
	} catch (error) {
		console.error('Reunion coupon validation error:', error);
		return res
			.status(500)
			.json({ valid: false, error: 'Could not validate coupon code' });
	}
};

/**
 * Create public reunion deposit checkout session (no auth required).
 * POST /stripe/create-reunion-checkout
 */
const createReunionCheckout = async (req, res) => {
	try {
		const {
			student_name,
			student_email,
			student_phone,
			success_url,
			cancel_url,
			terms_accepted,
			terms_version,
			coupon_code,
		} = req.body;

		if (!student_email || !success_url || !cancel_url) {
			return res.status(400).json({ error: 'Missing required parameters' });
		}

		// The deposit is non-refundable, so it may only be taken from someone who
		// explicitly accepted the current terms. Reject rather than silently
		// recording an unaccepted deposit.
		if (terms_accepted !== true) {
			return res.status(400).json({
				error:
					'The deposit terms must be accepted to continue. If you do not see them, please refresh the page.',
			});
		}

		if (terms_version !== REUNION_TERMS_VERSION) {
			return res.status(409).json({
				error:
					'The deposit terms have been updated. Please refresh the page and review them again.',
			});
		}

		// The coupon is re-resolved here rather than trusted from the client: the
		// quote the payer was shown carries no authority over what is charged.
		let discounts = [];
		let appliedCouponCode = null;
		let amountUsd = REUNION_DEPOSIT_USD;

		if (coupon_code) {
			const resolved = await resolveReunionCoupon(coupon_code);
			if (!resolved) {
				return res.status(400).json({ error: 'Invalid or expired coupon code' });
			}

			const { promotionCode, coupon } = resolved;
			discounts = promotionCode
				? [{ promotion_code: promotionCode.id }]
				: [{ coupon: coupon.id }];
			appliedCouponCode = promotionCode ? promotionCode.code : coupon.id;
			amountUsd = applyCouponToCents(REUNION_DEPOSIT_USD * 100, coupon) / 100;
		}

		const customer = await stripe.customers.create({
			email: student_email,
			metadata: { is_reunion_customer: 'true' },
		});

		const session = await stripe.checkout.sessions.create({
			payment_method_types: ['card'],
			line_items: [
				{
					price: REUNION_DEPOSIT_PRICE_ID,
					quantity: 1,
				},
			],
			mode: 'payment',
			success_url: success_url,
			cancel_url: cancel_url,
			customer: customer.id,
			...(discounts.length > 0 && { discounts }),
			metadata: {
				is_reunion_deposit: 'true',
				student_name: student_name || '',
				student_email: student_email,
				student_phone: student_phone || '',
				coupon_code: appliedCouponCode || '',
			},
		});

		// Store a pending order record; the webhook marks it completed and
		// overwrites these amounts with what Stripe actually charged.
		const stripeOrderStore = new StripeOrderStore(req.app.locals.pool);
		await stripeOrderStore.create({
			checkoutSessionId: session.id,
			paymentIntentId: null,
			customerId: customer.id,
			amountSubtotal: REUNION_DEPOSIT_USD * 100,
			amountTotal: Math.round(amountUsd * 100),
			currency: 'usd',
			paymentStatus: 'pending',
			status: 'pending',
		});

		// Record the payer and the terms they accepted, with the exact wording
		// shown to them. Stamped server-side at NOW().
		const reunionDepositStore = new ReunionDepositStore(req.app.locals.pool);
		await reunionDepositStore.create({
			studentName: student_name,
			studentEmail: student_email,
			studentPhone: student_phone,
			termsAccepted: true,
			termsVersion: REUNION_TERMS_VERSION,
			termsText: REUNION_TERMS_TEXT,
			provider: 'stripe',
			providerOrderId: session.id,
			amountUsd,
			couponCode: appliedCouponCode,
			status: 'pending',
		});

		return res.status(200).json({
			sessionId: session.id,
			url: session.url,
			orderId: null,
		});
	} catch (error) {
		console.error('Reunion checkout error:', error);
		res.status(500).json({ error: 'Failed to create reunion checkout session' });
	}
};

/**
 * A paid shop checkout: mark our order completed, fill in the buyer's email
 * from Stripe if they didn't give one, and email their PDF copy (once). Used
 * by the webhook and, as a safety net for a missed webhook, by the thank-you
 * page's routes once Stripe confirms the payment.
 */
const completePaidShopOrder = async (pool, session, order = null) => {
	const stripeOrderStore = new StripeOrderStore(pool);
	const current = order || (await stripeOrderStore.findByCheckoutSessionId(session.id));
	if (!current || session.payment_status !== 'paid') return;
	if (current.status !== 'completed') {
		await stripeOrderStore.updatePaymentStatus(session.id, {
			paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id,
			paymentStatus: 'paid',
			status: 'completed',
		});
		if (order) console.log(`Shop order ${current.id} completed from the thank-you page (no webhook had arrived)`);
	}
	if (!current.buyer_email) {
		const { value, error } = emailSchema.validate(session.customer_details?.email || '');
		if (value && !error) await new ShopPurchaseStore(pool).setMissingEmail('stripe', current.id, value);
	}
	await deliverShopPurchase(pool, 'stripe', session.id);
};

/**
 * Public resource download after shop purchase
 * GET /stripe/shop-download/:sessionId
 */
const shopDownload = async (req, res) => {
	try {
		const { sessionId } = req.params;

		// Verify payment was completed
		const stripeOrderStore = new StripeOrderStore(req.app.locals.pool);
		const order = await stripeOrderStore.findByCheckoutSessionId(sessionId);

		// Get the Stripe session to verify payment status directly
		const session = await stripe.checkout.sessions.retrieve(sessionId);

		if (!order) {
			return res.status(404).json({ error: 'Order not found' });
		}

		// Check payment status from Stripe session (more reliable than DB which might not be updated yet)
		if (session.payment_status !== 'paid') {
			return res.status(404).json({ error: 'Payment not completed yet' });
		}

		// Safety net: the webhook may not have arrived
		if (order.status !== 'completed') {
			completePaidShopOrder(req.app.locals.pool, session, order).catch((err) =>
				console.error('Completing shop order from download failed:', err.message)
			);
		}

		// Extract resource info from session metadata
		const resourceId = session.metadata?.resource_id;

		if (!resourceId) {
			return res.status(404).json({ error: 'Resource not found' });
		}

		// Get resource from database
		const { ResourceStore } = require('../models/resource');
		const resourceStore = new ResourceStore(req.app.locals.pool);
		const resource = await resourceStore.show(parseInt(resourceId));

		if (!resource) {
			return res.status(404).json({ error: 'Resource not found' });
		}

		const pdfBuffer = await generateResourcePdf(resource);

		res.setHeader('Content-Type', 'application/pdf');
		res.setHeader(
			'Content-Disposition',
			`attachment; filename="${pdfFileName(resource)}"`
		);
		res.setHeader('Content-Length', pdfBuffer.length);

		return res.send(pdfBuffer);
	} catch (error) {
		console.error('Shop download error:', error);
		res.status(500).json({ error: 'Failed to process download' });
	}
};

/**
 * Get resource info for shop purchase (without downloading)
 * GET /stripe/shop-info/:sessionId
 */
const shopInfo = async (req, res) => {
	try {
		const { sessionId } = req.params;

		// Verify payment was completed
		const stripeOrderStore = new StripeOrderStore(req.app.locals.pool);
		const order = await stripeOrderStore.findByCheckoutSessionId(sessionId);

		// Get the Stripe session to verify payment status directly
		const session = await stripe.checkout.sessions.retrieve(sessionId);

		if (!order) {
			return res.status(404).json({ error: 'Order not found' });
		}

		// Check payment status from Stripe session
		if (session.payment_status !== 'paid') {
			return res.status(404).json({ error: 'Payment not completed yet' });
		}

		// Safety net: the webhook may not have arrived
		if (order.status !== 'completed') {
			completePaidShopOrder(req.app.locals.pool, session, order).catch((err) =>
				console.error('Completing shop order from thank-you page failed:', err.message)
			);
		}

		// Extract resource info from session metadata
		const resourceId = session.metadata?.resource_id;

		if (!resourceId) {
			return res.status(404).json({ error: 'Resource not found' });
		}

		// Get resource from database
		const { ResourceStore } = require('../models/resource');
		const resourceStore = new ResourceStore(req.app.locals.pool);
		const resource = await resourceStore.show(parseInt(resourceId));

		if (!resource) {
			return res.status(404).json({ error: 'Resource not found' });
		}

		// Return resource info as JSON
		return res.json({
			success: true,
			resource: {
				id: resource.id,
				title: resource.title,
				author: resource.author || 'JingWu Foundation',
				type: resource.type || 'Resource',
				category: resource.category,
			},
			session_id: sessionId,
		});
	} catch (error) {
		console.error('Shop info error:', error);
		res.status(500).json({ error: 'Failed to get resource info' });
	}
};

/**
 * Stripe webhook handler
 * POST /stripe/webhook
 */
const webhook = async (req, res) => {
	try {
		const sig = req.headers['stripe-signature'];
		const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

		let event;
		try {
			event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
		} catch (err) {
			console.error('Webhook signature verification failed:', err.message);
			return res.status(400).send(`Webhook Error: ${err.message}`);
		}

		// Series membership events are handled on their own (handlers/membership.js)
		if (!(await handleStripeMembershipEvent(event, req.app.locals.pool))) {
			await handleStripeEvent(event, req.app.locals.pool);
		}

		res.json({ received: true });
	} catch (error) {
		console.error('Webhook processing failed');
		res.status(500).json({ error: 'Webhook processing failed' });
	}
};

/**
 * Get user's subscription status
 * GET /stripe/subscription/:userId
 */
const getSubscription = async (req, res) => {
	try {
		const userId = parseInt(req.params.userId);
		const customerStore = new StripeCustomerStore(req.app.locals.pool);
		const subscriptionStore = new StripeSubscriptionStore(req.app.locals.pool);

		// Find customer
		const stripeCustomer = await customerStore.findByUserId(userId);
		if (!stripeCustomer) {
			return res.status(404).json({ error: 'No subscription found' });
		}

		// Find subscription
		const subscription = await subscriptionStore.findByCustomerId(
			stripeCustomer.customer_id
		);
		if (!subscription) {
			return res.status(404).json({ error: 'No subscription found' });
		}

		res.json(subscription);
	} catch (error) {
		console.error('Get subscription error:', error);
		res.status(500).json({ error: 'Failed to get subscription' });
	}
};

/**
 * Get user's order history
 * GET /stripe/orders/:userId
 */
const getOrders = async (req, res) => {
	try {
		const userId = parseInt(req.params.userId);
		const customerStore = new StripeCustomerStore(req.app.locals.pool);
		const orderStore = new StripeOrderStore(req.app.locals.pool);

		// Find customer
		const stripeCustomer = await customerStore.findByUserId(userId);
		if (!stripeCustomer) {
			return res.json([]);
		}

		// Find orders
		const orders = await orderStore.findByCustomerId(
			stripeCustomer.customer_id
		);
		res.json(orders);
	} catch (error) {
		console.error('Get orders error:', error);
		res.status(500).json({ error: 'Failed to get orders' });
	}
};

/**
 * Verify payment success and complete enrollment
 * POST /stripe/verify-payment
 */
const verifyPayment = async (req, res) => {
	try {
		const { session_id, course_id, resource_id } = req.body;
		const userId = req.user.id;

		if (!session_id) {
			return res.status(400).json({ error: 'Session ID required' });
		}

		// Get session details from Stripe
		const session = await stripe.checkout.sessions.retrieve(session_id);

		if (
			session.payment_status === 'paid' &&
			session.metadata.user_id == userId
		) {
			// Payment was successful, complete the order
			const orderStore = new OrderStore(req.app.locals.pool);

			try {
				const completedOrder = await orderStore.completeFromStripe(
					session_id,
					session.payment_intent
				);

				return res.json({
					success: true,
					order_id: completedOrder.id,
					enrolled: true,
					resource_access: resource_id ? true : false,
				});
			} catch (error) {
				// Order might already be completed
				return res.json({
					success: true,
					message: 'Payment already processed',
					enrolled: true,
					resource_access: resource_id ? true : false,
				});
			}
		} else {
			return res
				.status(400)
				.json({ error: 'Payment not completed or user mismatch' });
		}
	} catch (error) {
		console.error('Payment verification error:', error);
		res.status(500).json({ error: 'Failed to verify payment' });
	}
};

/**
 * Handle Stripe webhook events
 */
async function handleStripeEvent(event, pool) {
	const stripeData = event?.data?.object ?? {};

	if (!stripeData || !('customer' in stripeData)) {
		return;
	}

	const customerId = stripeData.customer;

	if (!customerId || typeof customerId !== 'string') {
		console.error(`No customer received on event: ${JSON.stringify(event)}`);
		return;
	}

	let isSubscription = true;

	if (event.type === 'checkout.session.completed') {
		const { mode, payment_status } = stripeData;
		isSubscription = mode === 'subscription';

		if (
			(mode === 'payment' || mode === 'subscription') &&
			payment_status === 'paid'
		) {
			// Handle one-time payment (course purchases or Q&A bookings)
			const {
				id: checkout_session_id,
				payment_intent,
				amount_subtotal,
				amount_total,
				currency,
				metadata,
			} = stripeData;

			// Save to Stripe orders table (skip for shop/class purchases - they're already created)
			if (
				metadata?.is_shop_purchase !== 'true' &&
				metadata?.is_class_purchase !== 'true' &&
				metadata?.is_reunion_deposit !== 'true'
			) {
				const stripeOrderStore = new StripeOrderStore(pool);
				await stripeOrderStore.create({
					checkoutSessionId: checkout_session_id,
					paymentIntentId: payment_intent,
					customerId,
					amountSubtotal: amount_subtotal,
					amountTotal: amount_total,
					currency,
					paymentStatus: payment_status,
					status: 'completed',
				});
			}

			// Check if this is a Q&A consultation
			if (metadata?.is_qa_booking === 'true') {
				// Complete the consultation order first
				const { OrderStore } = require('../models/order');
				const orderStore = new OrderStore(pool);

				try {
					const completedOrder = await orderStore.completeFromStripe(
						checkout_session_id,
						payment_intent
					);

					// Only trigger AI response if order was successfully completed AND payment is confirmed
					if (
						metadata.appointment_type === 'written_guidance' &&
						completedOrder &&
						payment_status === 'paid'
					) {
						// Don't await - run in background to avoid webhook timeout
						// Pass minimal data to avoid holding webhook connections
						setTimeout(() => {
							handleWrittenGuidanceResponse(
								parseInt(metadata.user_id),
								metadata.notes,
								metadata.course_id,
								checkout_session_id // Pass session ID to prevent duplicates
							).catch((error) => {
								console.error('Background AI response failed:', error);
							});
						}, 100); // Small delay to ensure webhook completes first
					}
				} catch (error) {
					console.error('Failed to complete consultation order');
				}

				// Note: Booking is already created by frontend before payment
				// Webhook only handles payment/order completion
			} else if (metadata?.is_shop_purchase === 'true') {
				// Handle shop resource purchase - update existing stripe_orders record
				console.log(
					`Shop purchase completed for resource ID: ${metadata.resource_id}`
				);

				// Mark it paid, fill in a missing buyer email, email their PDF copy
				try {
					await completePaidShopOrder(pool, stripeData);
				} catch (error) {
					console.error('Failed to complete shop purchase:', error);
				}
			} else if (metadata?.is_class_purchase === 'true') {
				// Handle class fee payment - mark the pre-created order paid, then
				// reconcile enrollment by email (existing student = order only,
				// non-student = added to the class roster).
				const stripeOrderStore = new StripeOrderStore(pool);
				try {
					await stripeOrderStore.updatePaymentStatus(checkout_session_id, {
						paymentIntentId: payment_intent,
						paymentStatus: 'paid',
						status: 'completed',
					});
				} catch (error) {
					console.error(
						'Failed to update class purchase payment status:',
						error
					);
				}

				try {
					const { ClassesStore } = require('../models/class');
					const classesStore = new ClassesStore(pool);
					const result = await classesStore.enrollPaidStudent(
						parseInt(metadata.class_id),
						{ name: metadata.student_name, email: metadata.student_email }
					);
					console.log(
						`Class fee paid for class ${metadata.class_id} (${metadata.student_email}): ${result.status}`
					);
				} catch (error) {
					console.error('Failed class fee enrollment handling:', error);
					// Payment succeeded; enrollment issues must not fail the webhook
				}
			} else if (metadata?.is_reunion_deposit === 'true') {
				// Reunion deposit - mark the pre-created order paid (record only,
				// no enrollment). Payer name/email/phone live in the session metadata.
				// A coupon means the pending rows hold the expected amount, not the
				// charged one, so both records are corrected from the session.
				const stripeOrderStore = new StripeOrderStore(pool);
				try {
					await stripeOrderStore.updatePaymentStatus(checkout_session_id, {
						paymentIntentId: payment_intent,
						paymentStatus: 'paid',
						status: 'completed',
						amountSubtotal: amount_subtotal,
						amountTotal: amount_total,
					});
				} catch (error) {
					console.error(
						'Failed to update reunion deposit payment status:',
						error
					);
				}

				// Mark the deposit record (which carries the accepted terms) paid.
				try {
					const reunionDepositStore = new ReunionDepositStore(pool);
					await reunionDepositStore.markCompleted(
						'stripe',
						checkout_session_id,
						{
							amountUsd:
								amount_total == null ? undefined : amount_total / 100,
						}
					);
				} catch (error) {
					console.error('Failed to complete reunion deposit record:', error);
				}

				console.log(
					`Reunion deposit paid: ${metadata.student_name} <${metadata.student_email}> ${metadata.student_phone || ''}` +
						(metadata.coupon_code ? ` (coupon ${metadata.coupon_code})` : '')
				);
			} else {
				// Complete the main order (course/resource enrollment)
				const { OrderStore } = require('../models/order');
				const orderStore = new OrderStore(pool);

				try {
					await orderStore.completeFromStripe(
						checkout_session_id,
						payment_intent
					);
				} catch (error) {
					console.error('Failed to complete main order');
					// Stripe payment succeeded but order completion failed - needs manual review
				}
			}
		}
	}

	if (isSubscription) {
		await syncCustomerFromStripe(customerId, pool);

		// Handle subscription events
		if (
			(event.type === 'checkout.session.completed' &&
				stripeData.subscription) ||
			event.type.startsWith('customer.subscription.')
		) {
			try {
				// Get subscription ID based on event type
				let subscriptionId;
				let userId;

				if (event.type === 'checkout.session.completed') {
					subscriptionId = stripeData.subscription;
					userId = parseInt(stripeData.metadata.user_id);
				} else if (event.type.startsWith('customer.subscription.')) {
					subscriptionId = stripeData.id;
					// For subscription events, get user from customer
					const customerQuery = await pool.query(
						'SELECT user_id FROM stripe_customers WHERE customer_id = $1',
						[customerId]
					);
					if (customerQuery.rows.length === 0) {
						return;
					}
					userId = customerQuery.rows[0].user_id;
				}

				// Get the subscription details from Stripe
				const subscription = await stripe.subscriptions.retrieve(
					subscriptionId
				);

				// Determine subscription type and details
				let subscriptionType = 'general';
				let resourceId = null;
				let metadata = {};

				if (
					event.type === 'checkout.session.completed' &&
					stripeData.metadata?.is_ai_sifu_subscription === 'true'
				) {
					subscriptionType = 'ai_sifu';
					metadata = {
						description: 'AI Sifu Monthly Subscription',
						features: [
							'12 questions per month',
							'Personal AI martial arts guide',
						],
					};
				} else if (
					event.type === 'checkout.session.completed' &&
					stripeData.metadata?.is_qa_booking === 'true' &&
					stripeData.metadata?.appointment_type === 'intensive_mentorship'
				) {
					subscriptionType = 'intensive_mentorship';
					metadata = {
						description: 'Intensive Mentorship Monthly Subscription',
						features: [
							'Weekly 20-min calls',
							'3 questions per week',
							'Advanced training',
							'Dedicated instructor relationship',
						],
						appointment_type: stripeData.metadata.appointment_type,
						full_name: stripeData.metadata.full_name,
						email: stripeData.metadata.email,
						phone_number: stripeData.metadata.phone_number,
						start_time: stripeData.metadata.start_time,
						end_time: stripeData.metadata.end_time,
						notes: stripeData.metadata.notes,
					};
				} else if (
					event.type === 'checkout.session.completed' &&
					stripeData.metadata?.course_id
				) {
					subscriptionType = 'course';
					resourceId = parseInt(stripeData.metadata.course_id);
				} else if (event.type.startsWith('customer.subscription.')) {
					// For subscription events, determine type from product name or metadata
					const productName =
						subscription.items.data[0]?.price?.product?.name ||
						subscription.items.data[0]?.price?.nickname ||
						'';
					const productMetadata =
						subscription.items.data[0]?.price?.product?.metadata || {};

					if (
						productName.includes('AI Sifu') ||
						productName.includes('ai_sifu')
					) {
						subscriptionType = 'ai_sifu';
						metadata = {
							description: 'AI Sifu Monthly Subscription',
							features: [
								'12 questions per month',
								'Personal AI martial arts guide',
							],
						};
					} else if (
						productName.includes('Intensive Mentorship') ||
						productMetadata.appointment_type === 'intensive_mentorship'
					) {
						subscriptionType = 'intensive_mentorship';
						metadata = {
							description: 'Intensive Mentorship Monthly Subscription',
							features: [
								'Weekly 20-min calls',
								'3 questions per week',
								'Advanced training',
								'Dedicated instructor relationship',
							],
						};
					}
				}

				// Create subscription record in general subscriptions table
				const subscriptionSql = `
					INSERT INTO subscriptions (
						user_id, stripe_subscription_id, subscription_type, resource_id, 
						status, current_period_start, current_period_end, cancel_at_period_end,
						price_cents, metadata
					)
					VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
					ON CONFLICT (stripe_subscription_id) 
					DO UPDATE SET 
						status = EXCLUDED.status,
						current_period_start = EXCLUDED.current_period_start,
						current_period_end = EXCLUDED.current_period_end,
						cancel_at_period_end = EXCLUDED.cancel_at_period_end,
						updated_at = CURRENT_TIMESTAMP
				`;

				// Calculate price in cents from subscription
				const priceCents = subscription.items.data[0]?.price?.unit_amount || 0;

				// Skip creating 'general' subscriptions from customer.subscription.created events
				// These are handled better by checkout.session.completed events with proper metadata
				if (
					subscriptionType === 'general' &&
					event.type === 'customer.subscription.created'
				) {
					return;
				}

				// Validate and convert timestamps
				// Since Stripe API 2025-03-31.basil the period is on the subscription item
				const period = stripePeriod(subscription);
				const startDate = period.start || new Date();
				const endDate = period.end || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

				await pool.query(subscriptionSql, [
					userId,
					subscription.id,
					subscriptionType,
					resourceId,
					subscription.status,
					startDate,
					endDate,
					subscription.cancel_at_period_end,
					priceCents,
					JSON.stringify(metadata),
				]);
			} catch (error) {
				console.error('Error activating subscription:', error);
			}
		}
	}

	// Handle subscription deletion/cancellation events
	if (
		event.type === 'customer.subscription.deleted' ||
		(event.type === 'customer.subscription.updated' &&
			stripeData.status === 'canceled')
	) {
		try {
			const subscriptionId = stripeData.id;

			// Update subscription status in both tables
			await pool.query(
				'UPDATE subscriptions SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE stripe_subscription_id = $2',
				['cancelled', subscriptionId]
			);

			await pool.query(
				'UPDATE stripe_subscriptions SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE subscription_id = $2',
				['canceled', subscriptionId]
			);
		} catch (error) {
			console.error('Error updating cancelled subscription:', error);
		}
	}
}

/**
 * Sync customer subscription data from Stripe
 */
async function syncCustomerFromStripe(customerId, pool) {
	try {
		const subscriptionStore = new StripeSubscriptionStore(pool);

		// Fetch latest subscription data from Stripe
		const subscriptions = await stripe.subscriptions.list({
			customer: customerId,
			limit: 1,
			status: 'all',
			expand: ['data.default_payment_method'],
		});

		if (subscriptions.data.length === 0) {
			await subscriptionStore.upsert({
				customerId,
				subscriptionId: null,
				priceId: null,
				currentPeriodStart: null,
				currentPeriodEnd: null,
				cancelAtPeriodEnd: false,
				paymentMethodBrand: null,
				paymentMethodLast4: null,
				status: 'not_started',
			});
			return;
		}

		let subscription = subscriptions.data[0];

		// Fetch full subscription details to ensure we have period dates
		subscription = await stripe.subscriptions.retrieve(subscription.id, {
			expand: ['default_payment_method'],
		});
		await subscriptionStore.upsert({
			customerId,
			subscriptionId: subscription.id,
			priceId: subscription.items.data[0].price.id,
			currentPeriodStart: subscription.items.data[0]?.current_period_start ?? subscription.current_period_start,
			currentPeriodEnd: subscription.items.data[0]?.current_period_end ?? subscription.current_period_end,
			cancelAtPeriodEnd: subscription.cancel_at_period_end,
			paymentMethodBrand:
				subscription.default_payment_method?.card?.brand || null,
			paymentMethodLast4:
				subscription.default_payment_method?.card?.last4 || null,
			status: subscription.status,
		});
	} catch (error) {
		console.error('Failed to sync subscription for customer');
		throw error;
	}
}

/**
 * Stripe route handler - manages all Stripe-related endpoints
 */
const stripe_route = (app) => {
	// Public webhook endpoint (must use raw body parser)
	app.post('/stripe/webhook', webhook);

	// Public routes
	app.post('/stripe/create-qa-checkout-session', createQACheckout); // Q&A checkout can be used by guests
	app.post('/stripe/create-shop-checkout', createShopCheckout); // Shop checkout for public purchases
	app.post('/stripe/create-class-checkout', createClassCheckout); // Class fee checkout for guests (pay what you can)
	app.post('/stripe/create-reunion-checkout', createReunionCheckout); // Reunion deposit checkout for guests ($600, less any coupon)
	app.post('/stripe/validate-reunion-coupon', validateReunionCoupon); // Quote a coupon against the deposit; guest flow, so unauthenticated
	app.get('/stripe/shop-download/:sessionId', shopDownload); // Public download after shop purchase
	app.get('/stripe/shop-info/:sessionId', shopInfo); // Get resource info without download

	// Protected routes
	app.post('/stripe/create-checkout', authenticationToken, createCheckout);
	app.post('/stripe/validate-coupon', authenticationToken, validateCoupon);
	app.post('/stripe/verify-payment', authenticationToken, verifyPayment);
	app.get('/stripe/subscription/:userId', authenticateUserId, getSubscription);
	app.get('/stripe/orders/:userId', authenticateUserId, getOrders);
};

module.exports = stripe_route;
