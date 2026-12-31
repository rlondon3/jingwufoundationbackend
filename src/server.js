require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const express = require('express');
const { Pool } = require('pg');
const { guardPool } = require('./utilis/poolGuard');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const users_route = require('./handlers/users');
const courses_route = require('./handlers/courses');
const stripeRoute = require('./handlers/stripe');
const paypalRoute = require('./handlers/paypal');
const ordersRoute = require('./handlers/orders');
const messagesRoute = require('./handlers/messages');
const messageEventsRoute = require('./handlers/messageEvents');
const news_route = require('./handlers/news');
const newsletter_route = require('./handlers/newsletter');
const shop_purchases_route = require('./handlers/shopPurchases');
const resources_route = require('./handlers/resources');
const ai_sifu_route = require('./handlers/aiSifu');
const ai_conversations_route = require('./handlers/aiSIfuHistories');
const student_notes_route = require('./handlers/studentNotes');
const health_route = require('./handlers/health');
const reviews_route = require('./handlers/reviews');
const bookings_route = require('./handlers/bookings');
const classes_route = require('./handlers/classes');
const cloudinary_routes = require('./handlers/cloudinary');
const password_reset_route = require('./handlers/passwordReset');
const { password_reset_links_route } = require('./handlers/passwordResetLinks');
const { upload_signing_route } = require('./handlers/uploadSigning');
const terms_route = require('./handlers/termsOfService');
const blog_route = require('./handlers/blogs');
const media_route = require('./handlers/media');
const { playlists_route } = require('./handlers/playlists');
const { membership_route } = require('./handlers/membership');
const { membership_qa_route } = require('./handlers/membershipQa');
const { video_feedback_route } = require('./handlers/videoFeedback');
const { continue_learning_route } = require('./handlers/continueLearning');
const { ebook_reader_route } = require('./handlers/ebookReader');
const { platform_reviews_route } = require('./handlers/platformReviews');
const testimonials_route = require('./handlers/testimonials');
const guided_feedback_route = require('./handlers/guidedFeedback');
const { publication_feedback_route } = require('./handlers/publicationFeedback');
const { people_route } = require('./handlers/people');
const { curriculum_route } = require('./handlers/curriculum');
const { disciples_route } = require('./handlers/disciples');
const { message_feedback_flags_route } = require('./handlers/messageFeedbackFlags');
const { messaging_topics_route } = require('./handlers/messagingTopics');
const { feedback_license_route } = require('./handlers/feedbackLicense');
const { syllabi_route } = require('./handlers/syllabi');
const { startScheduledPublishing } = require('./utilis/scheduledPublishing');
const subscriptions_route = require('./handlers/subscriptions');
const coursePreviews_route = require('./handlers/coursePreviews');
const backup_routes = require('./handlers/backupRoutes');
const { coupon_route } = require('./handlers/coupons');

const app = express();
const PORT = process.env.PORT || 3000;
const address = `localhost:${PORT}`;

// Database connection
const pool = new Pool({
	connectionString: process.env.DATABASE_URL,
	max: 20, // Maximum number of connections in the pool
	idleTimeoutMillis: 30000, // Close idle connections after 30 seconds
	connectionTimeoutMillis: 5000, // Return an error after 5 seconds if connection could not be established
	allowExitOnIdle: true, // Allow pool to exit when idle
});

// Reclaim connections that code took and never returned (see utilis/poolGuard)
guardPool(pool);

// Connection leak detection (development only)
if (process.env.NODE_ENV === 'development') {
	pool.on('connect', () => {
		console.log('🔗 DB connection acquired');
	});

	pool.on('remove', () => {
		console.log('❌ DB connection removed');
	});

	// Monitor pool usage every 30 seconds
	setInterval(() => {
		const total = pool.totalCount;
		const idle = pool.idleCount;
		const waiting = pool.waitingCount;

		if (total > 15 || waiting > 0) {
			console.warn(
				'⚠️  Pool warning - Total:',
				total,
				'Idle:',
				idle,
				'Waiting:',
				waiting
			);
		}
	}, 30000);
}

pool.on('error', (err) => {
	console.error('❌ Pool error:', err.message);
});

// Make pool available to routes
app.locals.pool = pool;

// Test database connection
const testConnection = async () => {
	try {
		console.log('🔗 Testing database connection...');
		const result = await pool.query('SELECT NOW()');
		console.log('✅ Database connected successfully');
		console.log('🕒 Current time from DB:', result.rows[0].now);
	} catch (err) {
		console.error('❌ Database connection error:', err.message);
		console.error('❌ Full error:', err);
		console.error('❌ Server will continue but database operations will fail');
	}
};

// Trust proxy for accurate IP address detection
app.set('trust proxy', true);

// Middleware
app.use(helmet());
app.use(morgan('dev'));
// Express 5.0 compatible CORS setup
app.use((req, res, next) => {
	const origin = req.headers.origin;
	const allowedOrigins = [
		'http://localhost:3000',
		'http://localhost:5173',
		'http://127.0.0.1:5173',
		'https://jingwupai.org',
		'https://www.jingwupai.org',
	];

	if (allowedOrigins.includes(origin)) {
		res.setHeader('Access-Control-Allow-Origin', origin);
	}

	res.setHeader('Access-Control-Allow-Credentials', 'true');
	res.setHeader(
		'Access-Control-Allow-Methods',
		'GET, POST, PUT, DELETE, OPTIONS'
	);
	res.setHeader(
		'Access-Control-Allow-Headers',
		'Content-Type, Authorization, X-Requested-With, authorization'
	);

	if (req.method === 'OPTIONS') {
		res.status(200).end();
		return;
	}

	next();
});

app.use('/stripe/webhook', express.raw({ type: 'application/json' }));
app.use('/paypal/webhook', express.raw({ type: 'application/json' }));
app.use(express.urlencoded({ extended: false, limit: '30mb' }));
app.use(express.json({ limit: '30mb' }));

// Internal errors (database, code) never reach the browser: they're logged and
// replaced with a plain message. Friendly messages written for people pass.
const INTERNAL_ERROR = new RegExp(
	[
		"^(Can't|Could not|Cannot|Failed to) [^:]+: (Error|error|TypeError|ReferenceError)\\b",
		'\\b(error|Error): (relation|column|syntax|duplicate key|null value|insert or update|update or delete|invalid input|connect|timeout|there is no)',
		'\\b(ECONNREFUSED|ETIMEDOUT|ENOTFOUND)\\b',
		'violates [a-z ]*constraint',
		'Cannot read propert',
		'is not (a function|defined)',
	].join('|')
);
app.use((req, res, next) => {
	const json = res.json.bind(res);
	res.json = (body) => {
		if (body && typeof body === 'object' && !Array.isArray(body)) {
			for (const key of ['error', 'details', 'message']) {
				if (typeof body[key] === 'string' && INTERNAL_ERROR.test(body[key])) {
					console.error(`Hidden internal error (${req.method} ${req.path}):`, body[key]);
					body = { ...body };
					if (key === 'error') body.error = res.statusCode >= 500 ? 'Something went wrong. Please try again.' : 'That request could not be completed.';
					else delete body[key];
				}
			}
		}
		return json(body);
	};
	next();
});

// Checkout return addresses sent by the browser must be on this site, so a
// crafted request can't make Stripe or PayPal send a buyer somewhere else
const SITE_ORIGINS = new Set(
	['https://jingwupai.org', 'https://www.jingwupai.org', process.env.FRONTEND_URL]
		.concat(process.env.NODE_ENV === 'production' ? [] : ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:3000'])
		.filter(Boolean)
		.map((u) => {
			try {
				return new URL(u).origin;
			} catch {
				return null;
			}
		})
		.filter(Boolean)
);
app.use((req, res, next) => {
	if (req.method !== 'POST' || !req.body || typeof req.body !== 'object' || Buffer.isBuffer(req.body)) return next();
	for (const key of ['success_url', 'cancel_url', 'return_url', 'successUrl', 'cancelUrl', 'returnUrl']) {
		const value = req.body[key];
		if (value === undefined || value === null || value === '') continue;
		let origin = null;
		try {
			origin = new URL(String(value)).origin;
		} catch {}
		if (!origin || !SITE_ORIGINS.has(origin)) {
			return res.status(400).json({ error: 'Return address must be on jingwupai.org' });
		}
	}
	return next();
});

// Main route
app.get('/', function (_req, res) {
	res.json({
		message: 'Welcome to JingWu Foundation API',
		status: 'Server is running!',
		timestamp: new Date().toISOString(),
	});
});

// Route handlers
users_route(app);
health_route(app);
courses_route(app);
stripeRoute(app);
paypalRoute(app);
ordersRoute(app);
messagesRoute(app);
// messageEventsRoute(app): live-update stream switched off (it had no sign-in check); Messages checks for new messages instead
news_route(app);
newsletter_route(app);
shop_purchases_route(app);
resources_route(app);
reviews_route(app);
ai_sifu_route(app);
ai_conversations_route(app);
student_notes_route(app);
bookings_route(app);
classes_route(app);
cloudinary_routes(app);
password_reset_route(app);
password_reset_links_route(app);
upload_signing_route(app);
terms_route(app);
blog_route(app);
media_route(app);
playlists_route(app);
membership_route(app);
membership_qa_route(app);
video_feedback_route(app);
continue_learning_route(app);
ebook_reader_route(app);
platform_reviews_route(app);
testimonials_route(app);
guided_feedback_route(app);
publication_feedback_route(app);
people_route(app);
curriculum_route(app);
disciples_route(app);
message_feedback_flags_route(app);
messaging_topics_route(app);
feedback_license_route(app);
syllabi_route(app);
// Articles, news and newsletters set to go out at a chosen time
startScheduledPublishing(app.locals.pool);
// Articles placed after a playlist's free videos are Series Pass only (catches ones placed before the rule)
if (process.env.NODE_ENV !== 'test') {
	new (require('./models/playlist').PlaylistStore)(app.locals.pool)
		.passArticles()
		.catch((e) => console.error('Playlist article check failed:', e.message));
}
subscriptions_route(app);
coursePreviews_route(app);
backup_routes(app);
coupon_route(app);

// Error handling for unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
	console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (error) => {
	console.error('❌ Uncaught Exception:', error);
});

// Graceful shutdown
let isShuttingDown = false;

const gracefulShutdown = async (signal) => {
	if (isShuttingDown) {
		console.log('🔄 Shutdown already in progress...');
		return;
	}

	isShuttingDown = true;
	console.log(`\n🔄 Shutting down gracefully... (${signal})`);

	try {
		// Close database connections
		console.log('🔄 Closing database connections...');
		if (!pool.ended) {
			await pool.end();
			console.log('✅ Database connections closed');
		}

		console.log('✅ Graceful shutdown complete');
		process.exit(0);
	} catch (error) {
		console.error('❌ Error during shutdown:', error.message);
		process.exit(1);
	}
};

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Start server
const server = app.listen(PORT, async function () {
	console.log(`🚀 Starting app using the server on ${address}`);
	console.log(`📋 Environment: ${process.env.NODE_ENV || 'development'}`);
	await testConnection();
});

module.exports = app;
