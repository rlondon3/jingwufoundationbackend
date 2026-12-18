const { ShopPurchaseStore } = require('./shopPurchase');
const { giftKey } = require('../utilis/newsletterGift');

/**
 * Everyone the foundation has an email for, one row per person, built on
 * each load from the tables that already hold the emails (nothing copied,
 * so nothing goes stale): member accounts, newsletter subscribers, shop
 * purchases (card, PayPal, gifts, course add-ons), course purchases, class
 * rosters, bookings and reader-feedback invitations.
 *
 * People are merged by giftKey(email): case, "+tags" and Gmail dots ignored,
 * so jane+books@gmail.com and Ja.ne@gmail.com are one person.
 */

const keyOf = (email) => {
	const e = String(email || '').trim().toLowerCase();
	return e.includes('@') ? giftKey(e) : null;
};

const later = (a, b) => (!a ? b : !b ? a : new Date(a) > new Date(b) ? a : b);
const earlier = (a, b) => (!a ? b : !b ? a : new Date(a) < new Date(b) ? a : b);

class PeopleStore {
	constructor(pool) {
		this.pool = pool;
	}

	async list() {
		const q = (sql) => this.pool.query(sql).then((r) => r.rows);
		const [users, subscribers, purchases, courseOrders, classUsers, classManual, bookings, invitations] = await Promise.all([
			q(`SELECT id, name, email, is_admin, created_at, is_active, newsletter_unsubscribed_at, learning_interest
			   FROM users`),
			q('SELECT email, source, created_at, unsubscribed_at FROM newsletter_subscribers'),
			new ShopPurchaseStore(this.pool).list(),
			q(`SELECT u.email, c.title, COALESCE(o.completed_at, o.created_at) AS at
			   FROM orders o JOIN users u ON u.id = o.user_id JOIN courses c ON c.id = o.course_id
			   WHERE o.order_status = 'completed' AND o.course_id IS NOT NULL AND o.resource_id IS NULL`),
			q(`SELECT u.email, c.class_name, e.status, e.enrolled_at AS at
			   FROM class_enrollments e JOIN users u ON u.id = e.user_id JOIN classes c ON c.id = e.class_id`),
			q(`SELECT m.student_email AS email, m.student_name, c.class_name, m.status, m.enrolled_at AS at
			   FROM class_manual_enrollments m JOIN classes c ON c.id = m.class_id
			   WHERE m.student_email IS NOT NULL`),
			q(`SELECT email, full_name, appointment_type, status, start_time AS at
			   FROM bookings WHERE email IS NOT NULL`),
			q(`SELECT f.email, f.resource_id, r.title, f.sent_at, f.completed_at, f.coupon_redeemed_at, f.created_at
			   FROM publication_feedback_requests f JOIN resources r ON r.id = f.resource_id`),
		]);

		const people = new Map();
		const person = (email) => {
			const key = keyOf(email);
			if (!key) return null;
			if (!people.has(key)) {
				people.set(key, {
					key,
					emails: [],
					name: null,
					member: null,
					newsletter: null, // 'subscribed' | 'unsubscribed'
					learning_interest: null,
					ebooks: [],
					courses: [],
					classes: [],
					bookings: [],
					feedback: [],
					first_seen: null,
					last_activity: null,
				});
			}
			const p = people.get(key);
			const e = String(email).trim().toLowerCase();
			if (!p.emails.includes(e)) p.emails.push(e);
			return p;
		};
		const seen = (p, at) => {
			p.first_seen = earlier(p.first_seen, at);
			p.last_activity = later(p.last_activity, at);
		};

		// Admins (and their test purchases) aren't people to reach
		const adminKeys = new Set(users.filter((u) => u.is_admin).map((u) => keyOf(u.email)));
		const personFor = person;
		const personOrSkip = (email) => (adminKeys.has(keyOf(email)) ? null : personFor(email));

		for (const u of users) {
			if (u.is_admin) continue;
			const p = personOrSkip(u.email);
			if (!p) continue;
			p.name = u.name || p.name;
			p.member = { id: u.id, joined: u.created_at, active: u.is_active !== false };
			p.learning_interest = u.learning_interest || null;
			if (u.newsletter_unsubscribed_at) p.newsletter = 'unsubscribed';
			seen(p, u.created_at);
		}
		for (const s of subscribers) {
			const p = personOrSkip(s.email);
			if (!p) continue;
			// An unsubscribe anywhere wins
			if (s.unsubscribed_at) p.newsletter = 'unsubscribed';
			else if (p.newsletter !== 'unsubscribed') p.newsletter = 'subscribed';
			seen(p, s.created_at);
		}
		for (const b of purchases) {
			const p = personOrSkip(b.buyer_email);
			if (!p) continue;
			p.ebooks.push({
				resource_id: b.resource_id,
				title: b.resource_title,
				at: b.created_at,
				how: b.provider, // stripe | paypal | gift | member
			});
			seen(p, b.created_at);
		}
		for (const c of courseOrders) {
			const p = personOrSkip(c.email);
			if (!p) continue;
			p.courses.push({ title: c.title, at: c.at });
			seen(p, c.at);
		}
		for (const c of [...classUsers, ...classManual]) {
			const p = personOrSkip(c.email);
			if (!p) continue;
			if (!p.name && c.student_name) p.name = c.student_name;
			p.classes.push({ title: c.class_name, status: c.status, at: c.at });
			seen(p, c.at);
		}
		for (const b of bookings) {
			const p = personOrSkip(b.email);
			if (!p) continue;
			if (!p.name && b.full_name) p.name = b.full_name;
			p.bookings.push({ type: b.appointment_type, status: b.status, at: b.at });
			seen(p, b.at);
		}
		for (const f of invitations) {
			const p = personOrSkip(f.email);
			if (!p) continue;
			p.feedback.push({
				resource_id: f.resource_id,
				title: f.title,
				status: f.coupon_redeemed_at ? 'code used' : f.completed_at ? 'answered' : f.sent_at ? 'invited' : 'not sent',
				at: f.completed_at || f.sent_at || f.created_at,
			});
		}

		const byDate = (a, b) => new Date(b.at || 0) - new Date(a.at || 0);
		return [...people.values()]
			.map((p) => {
				p.ebooks.sort(byDate);
				p.courses.sort(byDate);
				p.classes.sort(byDate);
				p.bookings.sort(byDate);
				p.feedback.sort(byDate);
				// Ebooks bought (once each) with no invitation yet about that book
				const asked = new Set(p.feedback.map((f) => f.resource_id));
				const books = new Map();
				for (const e of p.ebooks) if (!books.has(e.resource_id)) books.set(e.resource_id, e);
				p.not_asked = [...books.values()]
					.filter((e) => !asked.has(e.resource_id))
					.map(({ resource_id, title }) => ({ resource_id, title }));
				// The address to write to: the member account's if any (read first), else the first seen
				p.email = p.emails[0];
				return p;
			})
			.sort((a, b) => new Date(b.last_activity || 0) - new Date(a.last_activity || 0));
	}
}

module.exports = { PeopleStore };
