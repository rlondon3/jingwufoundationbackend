const crypto = require('crypto');

/**
 * Reader feedback for publications. Readers are guest buyers: the admin
 * emails each a private link (a random token; only its hash is stored),
 * they answer the publication's questions, and get a one-time discount code.
 * Featured answers show on the publication page, like a course's.
 */

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const newToken = () => crypto.randomBytes(24).toString('base64url');

/** "Jane Doe" -> "Jane D."; blank -> "A reader" */
const displayName = (name) => {
	const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
	if (!parts.length) return 'A reader';
	return parts.length === 1 ? parts[0] : `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
};

class PublicationFeedbackStore {
	constructor(pool) {
		this.pool = pool;
	}

	// ---- Questions ----

	async questions(resourceId, { activeOnly = true } = {}) {
		const res = await this.pool.query(
			`SELECT id, resource_id, question_text, question_type, is_required, display_order, is_active
			 FROM publication_feedback_questions
			 WHERE resource_id = $1 ${activeOnly ? 'AND is_active' : ''}
			 ORDER BY display_order, id`,
			[resourceId]
		);
		return res.rows;
	}

	async addQuestion(resourceId, { question_text, question_type = 'text', is_required = false }) {
		const res = await this.pool.query(
			`INSERT INTO publication_feedback_questions (resource_id, question_text, question_type, is_required, display_order)
			 VALUES ($1, $2, $3, $4,
			   COALESCE((SELECT MAX(display_order) + 1 FROM publication_feedback_questions WHERE resource_id = $1), 0))
			 RETURNING *`,
			[resourceId, question_text, question_type, is_required]
		);
		return res.rows[0];
	}

	async updateQuestion(id, { question_text, question_type, is_required, display_order }) {
		const res = await this.pool.query(
			`UPDATE publication_feedback_questions SET
			   question_text = COALESCE($2, question_text),
			   question_type = COALESCE($3, question_type),
			   is_required = COALESCE($4, is_required),
			   display_order = COALESCE($5, display_order),
			   updated_at = now()
			 WHERE id = $1 AND is_active RETURNING *`,
			[id, question_text ?? null, question_type ?? null, is_required ?? null, display_order ?? null]
		);
		return res.rows[0];
	}

	/** Answered questions are kept (hidden) so their answers survive */
	async removeQuestion(id) {
		const answered = await this.pool.query(
			'SELECT 1 FROM publication_feedback_responses WHERE question_id = $1 LIMIT 1',
			[id]
		);
		if (answered.rows.length) {
			await this.pool.query(
				'UPDATE publication_feedback_questions SET is_active = false, updated_at = now() WHERE id = $1',
				[id]
			);
		} else {
			await this.pool.query('DELETE FROM publication_feedback_questions WHERE id = $1', [id]);
		}
	}

	// ---- Requests (the emailed invitations) ----

	/** A new invitation; returns the row plus the raw token (for the link only) */
	async createRequest(resourceId, { email, discount_percent, personal_note }) {
		const token = newToken();
		const res = await this.pool.query(
			`INSERT INTO publication_feedback_requests (resource_id, email, token_hash, discount_percent, personal_note)
			 VALUES ($1, $2, $3, $4, $5) RETURNING *`,
			[resourceId, email, hashToken(token), discount_percent, personal_note || null]
		);
		return { request: res.rows[0], token };
	}

	/** A fresh link for an unanswered invitation (the old link stops working) */
	async renewToken(id) {
		const token = newToken();
		const res = await this.pool.query(
			`UPDATE publication_feedback_requests SET token_hash = $2
			 WHERE id = $1 AND completed_at IS NULL RETURNING *`,
			[id, hashToken(token)]
		);
		return res.rows[0] ? { request: res.rows[0], token } : null;
	}

	async markSent(id, error = null) {
		await this.pool.query(
			`UPDATE publication_feedback_requests
			 SET sent_at = CASE WHEN $2::text IS NULL THEN now() ELSE sent_at END, email_error = $2
			 WHERE id = $1`,
			[id, error]
		);
	}

	async requests(resourceId) {
		const res = await this.pool.query(
			`SELECT id, email, discount_percent, sent_at, email_error, completed_at, reviewer_name,
			        coupon_code, coupon_expires_at, coupon_redeemed_at, created_at
			 FROM publication_feedback_requests WHERE resource_id = $1
			 ORDER BY created_at DESC`,
			[resourceId]
		);
		return res.rows;
	}

	async requestById(id) {
		const res = await this.pool.query('SELECT * FROM publication_feedback_requests WHERE id = $1', [id]);
		return res.rows[0];
	}

	async requestByToken(token) {
		const res = await this.pool.query(
			`SELECT r.*, res.title AS resource_title
			 FROM publication_feedback_requests r JOIN resources res ON res.id = r.resource_id
			 WHERE r.token_hash = $1`,
			[hashToken(token)]
		);
		return res.rows[0];
	}

	async deleteRequest(id) {
		await this.pool.query('DELETE FROM publication_feedback_requests WHERE id = $1', [id]);
	}

	/**
	 * Save a reader's answers and close the invitation, once. Returns false
	 * if it was already answered (a second tab, a double click).
	 */
	async saveAnswers(requestId, reviewerName, answers) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			const claimed = await client.query(
				`UPDATE publication_feedback_requests SET completed_at = now(), reviewer_name = $2
				 WHERE id = $1 AND completed_at IS NULL RETURNING id`,
				[requestId, reviewerName || null]
			);
			if (!claimed.rows.length) {
				await client.query('ROLLBACK');
				return false;
			}
			for (const a of answers) {
				await client.query(
					`INSERT INTO publication_feedback_responses (request_id, question_id, response_text, response_boolean)
					 VALUES ($1, $2, $3, $4)`,
					[requestId, a.question_id, a.response_text ?? null, a.response_boolean ?? null]
				);
			}
			await client.query('COMMIT');
			return true;
		} catch (error) {
			await client.query('ROLLBACK').catch(() => {});
			throw error;
		} finally {
			client.release();
		}
	}

	async setCoupon(requestId, code, expiresAt) {
		await this.pool.query(
			'UPDATE publication_feedback_requests SET coupon_code = $2, coupon_expires_at = $3 WHERE id = $1',
			[requestId, code, expiresAt]
		);
	}

	// ---- Reader codes paid with PayPal (Stripe doesn't see those) ----

	/** A PayPal checkout is using this code: note its order */
	async notePayPalUse(code, paypalOrderId) {
		if (!code || !paypalOrderId) return;
		await this.pool.query(
			`UPDATE publication_feedback_requests SET coupon_paypal_order_id = $2
			 WHERE coupon_code = $1 AND coupon_redeemed_at IS NULL`,
			[String(code).trim().toUpperCase(), paypalOrderId]
		);
	}

	/** That PayPal order was paid: the code is used. Returns the code(s) to retire. */
	async redeemForPayPalOrder(paypalOrderId) {
		const res = await this.pool.query(
			`UPDATE publication_feedback_requests SET coupon_redeemed_at = now()
			 WHERE coupon_paypal_order_id = $1 AND coupon_redeemed_at IS NULL
			 RETURNING coupon_code`,
			[paypalOrderId]
		);
		return res.rows.map((r) => r.coupon_code);
	}

	// ---- Answers and what the page shows ----

	/** Every answer for the admin, newest first */
	async responses(resourceId) {
		const res = await this.pool.query(
			`SELECT fr.id, fr.question_id, q.question_text, q.question_type, fr.response_text, fr.response_boolean,
			        fr.is_featured, r.reviewer_name, r.email, r.completed_at
			 FROM publication_feedback_responses fr
			 JOIN publication_feedback_requests r ON r.id = fr.request_id
			 JOIN publication_feedback_questions q ON q.id = fr.question_id
			 WHERE r.resource_id = $1
			 ORDER BY r.completed_at DESC, q.display_order, q.id`,
			[resourceId]
		);
		return res.rows;
	}

	async setFeatured(responseId, isFeatured) {
		const res = await this.pool.query(
			`UPDATE publication_feedback_responses SET is_featured = $2
			 WHERE id = $1 AND COALESCE(btrim(response_text), '') <> '' RETURNING id, is_featured`,
			[responseId, isFeatured]
		);
		return res.rows[0];
	}

	async setHeading(resourceId, heading) {
		await this.pool.query('UPDATE resources SET featured_feedback_heading = $2 WHERE id = $1', [
			resourceId,
			heading ? String(heading).trim().slice(0, 150) : null,
		]);
	}

	/**
	 * What the publication page shows, in the course page's shape:
	 * { has_feedback, heading, questions: [{ question_id, question_text, responses: [{ id, text, name }] }] }.
	 * has_feedback is false until any reader has answered: then the page
	 * shows nothing at all.
	 */
	async featured(resourceId) {
		const resource = await this.pool.query(
			'SELECT featured_feedback_heading FROM resources WHERE id = $1 AND is_published',
			[resourceId]
		);
		if (!resource.rows.length) return null;
		const answered = await this.pool.query(
			'SELECT 1 FROM publication_feedback_requests WHERE resource_id = $1 AND completed_at IS NOT NULL LIMIT 1',
			[resourceId]
		);
		const rows = await this.pool.query(
			`SELECT q.id AS question_id, q.question_text, fr.id, fr.response_text, r.reviewer_name
			 FROM publication_feedback_responses fr
			 JOIN publication_feedback_questions q ON q.id = fr.question_id
			 JOIN publication_feedback_requests r ON r.id = fr.request_id
			 WHERE r.resource_id = $1 AND fr.is_featured AND COALESCE(btrim(fr.response_text), '') <> ''
			 ORDER BY q.display_order, q.id, r.completed_at DESC`,
			[resourceId]
		);
		const questions = [];
		for (const row of rows.rows) {
			let q = questions.find((x) => x.question_id === row.question_id);
			if (!q) {
				q = { question_id: row.question_id, question_text: row.question_text, responses: [] };
				questions.push(q);
			}
			q.responses.push({ id: row.id, text: row.response_text.trim(), name: displayName(row.reviewer_name) });
		}
		return {
			has_feedback: answered.rows.length > 0,
			heading: resource.rows[0].featured_feedback_heading,
			questions,
		};
	}
}

module.exports = { PublicationFeedbackStore, displayName };
