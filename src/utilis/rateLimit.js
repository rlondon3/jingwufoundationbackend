// utilis/rateLimit.js

/**
 * Small in-memory rate limiter for public endpoints (per client IP, per
 * route). Enough for one server instance; counts reset on restart.
 */
/**
 * The server sets 'trust proxy', so req.ip is the left-most X-Forwarded-For
 * entry, which the client can write itself. The right-most entry is the one
 * Railway's edge proxy appended for the real connection, so key on that.
 */
const clientIp = (req) => {
	const forwarded = req.headers['x-forwarded-for'];
	if (typeof forwarded === 'string' && forwarded.trim()) {
		return forwarded.split(',').pop().trim();
	}
	return req.socket.remoteAddress || 'unknown';
};

const rateLimit = ({ windowMs, max }) => {
	const hits = new Map();
	setInterval(() => {
		const now = Date.now();
		for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
	}, windowMs).unref();

	return (req, res, next) => {
		const now = Date.now();
		const key = clientIp(req);
		const entry = hits.get(key);
		if (!entry || entry.resetAt <= now) {
			hits.set(key, { count: 1, resetAt: now + windowMs });
			return next();
		}
		entry.count += 1;
		if (entry.count > max) {
			res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
			return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
		}
		return next();
	};
};

module.exports = { rateLimit, clientIp };
