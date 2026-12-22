require('dotenv').config();
const { attributionLine, publicName } = require('../utilis/publicName');
const Joi = require('joi');

/**
 * TestimonialsStore handles all instructor testimonial operations
 * Manages testimonial submissions, approval workflow, and display
 */
class TestimonialsStore {
	constructor(pool) {
		this.pool = pool;
	}

	// ========================
	// PUBLIC OPERATIONS
	// ========================

	/**
	 * Get all approved and public testimonials
	 */
	async getPublicTestimonials(limit = null, featuredOnly = false, courseId = null) {
		try {
			// A testimonial from a member's message: the name line is derived from
			// their profile now ("First L., Art, N years"), and it is left out if
			// they were flagged or have no consent on record
			const params = [];
			let sql = `
				SELECT 
					t.id, t.student_name, t.student_location, t.instructor_context,
					t.testimonial_text, t.photo_url, t.video_url, t.is_featured,
					t.submitted_at, t.approved_at, t.course_id,
					u.first_name, u.last_name, u.martial_art, u.experience
				FROM testimonials t
				LEFT JOIN users u ON u.id = t.user_id
				WHERE t.is_approved = true AND t.is_public = true
					AND (t.user_id IS NULL OR (u.feedback_consent AND NOT u.name_flagged))
			`;

			if (featuredOnly) {
				sql += ` AND t.is_featured = true`;
			}
			if (courseId) {
				params.push(courseId);
				sql += ` AND t.course_id = $${params.length}`;
			}

			sql += ` ORDER BY t.is_featured DESC, t.approved_at DESC`;

			if (limit) {
				params.push(limit);
				sql += ` LIMIT $${params.length}`;
			}

			const res = await this.pool.query(sql, params);

			return res.rows.map(({ first_name, last_name, martial_art, experience, ...t }) => {
				if (!first_name) return t;
				const line = attributionLine({ first_name, last_name, martial_art, experience });
				const name = publicName(first_name, last_name);
				return {
					...t,
					student_name: name || t.student_name,
					// "Taijiquan, 25 years" (the name is shown on its own line)
					instructor_context: line ? line.slice(name.length + 2) : t.instructor_context,
					attribution: line,
				};
			});
		} catch (error) {
			throw new Error(`Can't retrieve public testimonials: ${error}`);
		}
	}

	/**
	 * Get featured testimonials only
	 */
	async getFeaturedTestimonials(limit = 5) {
		try {
			return await this.getPublicTestimonials(limit, true);
		} catch (error) {
			throw new Error(`Can't retrieve featured testimonials: ${error}`);
		}
	}

	/**
	 * Submit new testimonial
	 */
	async submitTestimonial(testimonialData) {
		try {
			const sql = `
				INSERT INTO testimonials (
					student_name, student_email, student_location, 
					instructor_context, testimonial_text, photo_url, video_url
				) VALUES ($1, $2, $3, $4, $5, $6, $7)
				RETURNING *
			`;

			const res = await this.pool.query(sql, [
				testimonialData.student_name,
				testimonialData.student_email || null,
				testimonialData.student_location || null,
				testimonialData.instructor_context,
				testimonialData.testimonial_text,
				testimonialData.photo_url || null,
				testimonialData.video_url || null,
			]);

			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not submit testimonial: ${error}`);
		}
	}

	// ========================
	// ADMIN OPERATIONS
	// ========================

	/**
	 * Get all testimonials with optional status filter
	 */
	async getAllTestimonials(status = null) {
		try {
			let sql = `
				SELECT * FROM testimonials
			`;
			let params = [];

			if (status === 'pending') {
				sql += ` WHERE is_approved = false`;
			} else if (status === 'approved') {
				sql += ` WHERE is_approved = true`;
			} else if (status === 'featured') {
				sql += ` WHERE is_featured = true`;
			}

			sql += ` ORDER BY submitted_at DESC`;

			const res = await this.pool.query(sql, params);
			return res.rows;
		} catch (error) {
			throw new Error(`Can't retrieve all testimonials: ${error}`);
		}
	}

	/**
	 * Approve testimonial
	 */
	async approveTestimonial(id, adminName) {
		try {
			const sql = `
				UPDATE testimonials 
				SET is_approved = true, approved_at = CURRENT_TIMESTAMP, 
					approved_by = $2, updated_at = CURRENT_TIMESTAMP
				WHERE id = $1 
				RETURNING *
			`;

			const res = await this.pool.query(sql, [id, adminName]);

			if (res.rows.length === 0) {
				throw new Error('Testimonial not found');
			}

			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not approve testimonial: ${error}`);
		}
	}

	/**
	 * Reject testimonial (set as not approved)
	 */
	async rejectTestimonial(id, adminName) {
		try {
			const sql = `
				UPDATE testimonials 
				SET is_approved = false, approved_at = NULL, 
					approved_by = $2, updated_at = CURRENT_TIMESTAMP
				WHERE id = $1 
				RETURNING *
			`;

			const res = await this.pool.query(sql, [id, adminName]);

			if (res.rows.length === 0) {
				throw new Error('Testimonial not found');
			}

			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not reject testimonial: ${error}`);
		}
	}

	/**
	 * Toggle featured status
	 */
	async toggleFeatured(id) {
		try {
			const sql = `
				UPDATE testimonials 
				SET is_featured = NOT is_featured, updated_at = CURRENT_TIMESTAMP
				WHERE id = $1 
				RETURNING *
			`;

			const res = await this.pool.query(sql, [id]);

			if (res.rows.length === 0) {
				throw new Error('Testimonial not found');
			}

			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not toggle featured status: ${error}`);
		}
	}

	/**
	 * Update testimonial
	 */
	async updateTestimonial(id, testimonialData) {
		try {
			const sql = `
				UPDATE testimonials 
				SET student_name = $2, student_email = $3, student_location = $4,
					instructor_context = $5, testimonial_text = $6, photo_url = $7,
					video_url = $8, updated_at = CURRENT_TIMESTAMP
				WHERE id = $1 
				RETURNING *
			`;

			const res = await this.pool.query(sql, [
				id,
				testimonialData.student_name,
				testimonialData.student_email || null,
				testimonialData.student_location || null,
				testimonialData.instructor_context,
				testimonialData.testimonial_text,
				testimonialData.photo_url || null,
				testimonialData.video_url || null,
			]);

			if (res.rows.length === 0) {
				throw new Error('Testimonial not found');
			}

			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not update testimonial: ${error}`);
		}
	}

	/**
	 * Delete testimonial
	 */
	async deleteTestimonial(id) {
		try {
			const sql = 'DELETE FROM testimonials WHERE id = $1 RETURNING *';
			const res = await this.pool.query(sql, [id]);

			if (res.rows.length === 0) {
				throw new Error('Testimonial not found');
			}

			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not delete testimonial: ${error}`);
		}
	}

	/**
	 * Get testimonial statistics
	 */
	async getTestimonialStats() {
		try {
			const sql = `
				SELECT 
					COUNT(*) as total_testimonials,
					COUNT(*) FILTER (WHERE is_approved = true) as approved_testimonials,
					COUNT(*) FILTER (WHERE is_approved = false) as pending_testimonials,
					COUNT(*) FILTER (WHERE is_featured = true) as featured_testimonials,
					COUNT(*) FILTER (WHERE is_public = true AND is_approved = true) as public_testimonials
				FROM testimonials
			`;

			const res = await this.pool.query(sql);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not get testimonial statistics: ${error}`);
		}
	}
}

/**
 * Validation schema for testimonial data
 */
function validateTestimonial(testimonialData) {
	const testimonialSchema = Joi.object({
		student_name: Joi.string().min(2).max(100).required(),
		student_email: Joi.string().email().max(255).allow('', null),
		student_location: Joi.string().max(100).allow('', null),
		instructor_context: Joi.string().min(10).max(200).required(),
		testimonial_text: Joi.string().min(100).max(2000).required(),
		photo_url: Joi.string().uri().allow('', null),
		video_url: Joi.string().uri().allow('', null),
	});

	return testimonialSchema.validate(testimonialData);
}

module.exports = {
	TestimonialsStore,
	validateTestimonial,
};
