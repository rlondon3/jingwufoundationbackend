require('dotenv').config();
const Joi = require('joi');

/**
 * GuidedFeedbackStore handles all guided feedback operations
 * Manages questions, triggers, and responses tied to course progress
 */
class GuidedFeedbackStore {
	constructor(pool) {
		this.pool = pool;
	}

	// ========================
	// QUESTION MANAGEMENT
	// ========================

	/**
	 * Get active questions for a course (latest version)
	 */
	async getCourseQuestions(courseId) {
		try {
			const sql = `
				SELECT * FROM course_feedback_questions 
				WHERE course_id = $1 AND is_active = true
				ORDER BY display_order ASC
			`;

			const res = await this.pool.query(sql, [courseId]);
			return res.rows;
		} catch (error) {
			throw new Error(`Can't retrieve course questions: ${error}`);
		}
	}

	/**
	 * Create new question for course
	 */
	async createQuestion(questionData) {
		try {
			const sql = `
				INSERT INTO course_feedback_questions 
				(course_id, question_text, question_type, is_required, display_order, version)
				VALUES ($1, $2, $3, $4, $5, $6) RETURNING *
			`;

			const res = await this.pool.query(sql, [
				questionData.course_id,
				questionData.question_text,
				questionData.question_type,
				questionData.is_required || false,
				questionData.display_order,
				questionData.version || 1,
			]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not create question: ${error}`);
		}
	}

	/**
	 * Update question (creates new version)
	 */
	async updateQuestion(questionId, questionData) {
		let client;
		try {
			client = await this.pool.connect();
			await client.query('BEGIN');

			// Get current question to copy course_id and increment version
			const currentRes = await client.query(
				'SELECT * FROM course_feedback_questions WHERE id = $1',
				[questionId]
			);

			if (currentRes.rows.length === 0) {
				throw new Error('Question not found');
			}

			const current = currentRes.rows[0];

			// Deactivate old version
			await client.query(
				'UPDATE course_feedback_questions SET is_active = false WHERE id = $1',
				[questionId]
			);

			// Create new version
			const newVersionSql = `
				INSERT INTO course_feedback_questions 
				(course_id, question_text, question_type, is_required, display_order, version)
				VALUES ($1, $2, $3, $4, $5, $6) RETURNING *
			`;

			const newRes = await client.query(newVersionSql, [
				current.course_id,
				questionData.question_text || current.question_text,
				questionData.question_type || current.question_type,
				questionData.is_required !== undefined
					? questionData.is_required
					: current.is_required,
				questionData.display_order !== undefined
					? questionData.display_order
					: current.display_order,
				current.version + 1,
			]);

			await client.query('COMMIT');
			return newRes.rows[0];
		} catch (error) {
			if (client) await client.query('ROLLBACK').catch(() => {});
			throw new Error(`Could not update question: ${error}`);
		} finally {
			client?.release();
		}
	}

	/**
	 * Delete question (deactivate)
	 */
	async deleteQuestion(questionId) {
		try {
			const sql = `
				UPDATE course_feedback_questions 
				SET is_active = false, updated_at = CURRENT_TIMESTAMP
				WHERE id = $1 RETURNING *
			`;

			const res = await this.pool.query(sql, [questionId]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not delete question: ${error}`);
		}
	}

	// ========================
	// TRIGGER MANAGEMENT
	// ========================

	/**
	 * Get active triggers for a course
	 */
	async getCourseTriggers(courseId) {
		try {
			const sql = `
				SELECT * FROM course_feedback_triggers 
				WHERE course_id = $1 AND is_active = true
				ORDER BY trigger_percentage ASC
			`;

			const res = await this.pool.query(sql, [courseId]);
			return res.rows;
		} catch (error) {
			throw new Error(`Can't retrieve course triggers: ${error}`);
		}
	}

	/**
	 * Create feedback trigger
	 */
	async createTrigger(triggerData) {
		try {
			const sql = `
				INSERT INTO course_feedback_triggers 
				(course_id, trigger_percentage, is_blocking)
				VALUES ($1, $2, $3) RETURNING *
			`;

			const res = await this.pool.query(sql, [
				triggerData.course_id,
				triggerData.trigger_percentage,
				triggerData.is_blocking || false,
			]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not create trigger: ${error}`);
		}
	}

	/**
	 * Update trigger
	 */
	async updateTrigger(triggerId, triggerData) {
		try {
			const sql = `
				UPDATE course_feedback_triggers 
				SET trigger_percentage = $1, is_blocking = $2, updated_at = CURRENT_TIMESTAMP
				WHERE id = $3 RETURNING *
			`;

			const res = await this.pool.query(sql, [
				triggerData.trigger_percentage,
				triggerData.is_blocking,
				triggerId,
			]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not update trigger: ${error}`);
		}
	}

	/**
	 * Delete trigger
	 */
	async deleteTrigger(triggerId) {
		try {
			const sql = `
				UPDATE course_feedback_triggers 
				SET is_active = false, updated_at = CURRENT_TIMESTAMP
				WHERE id = $1 RETURNING *
			`;

			const res = await this.pool.query(sql, [triggerId]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not delete trigger: ${error}`);
		}
	}

	// ========================
	// FEEDBACK RESPONSES
	// ========================

	/**
	 * Check if user should be prompted for feedback
	 */
	async shouldTriggerFeedback(userId, courseId, currentProgress) {
		try {
			const sql = `
				SELECT t.*, 
					CASE WHEN r.id IS NULL OR r.feedback_completed_at IS NULL THEN true ELSE false END as needs_feedback
				FROM course_feedback_triggers t
				LEFT JOIN reviews r ON r.user_id = $1 AND r.course_id = $2 
					AND r.is_guided_feedback = true AND r.triggered_at_percentage = t.trigger_percentage
				WHERE t.course_id = $2 AND t.is_active = true 
					AND t.trigger_percentage <= $3
				ORDER BY t.trigger_percentage DESC
				LIMIT 1
			`;

			const res = await this.pool.query(sql, [userId, courseId, currentProgress]);

			if (res.rows.length > 0) {
				const trigger = res.rows[0];
				if (trigger.needs_feedback) {
					return trigger;
				}
			}
			
			return null;
		} catch (error) {
			throw new Error(`Could not check feedback trigger: ${error}`);
		}
	}

	/**
	 * Create guided feedback review and get questions
	 */
	async initiateFeedback(userId, courseId, triggerPercentage) {
		let client;
		try {
			
			client = await this.pool.connect();
			await client.query('BEGIN');

			// Check for existing incomplete review first
			const existingReviewSql = `
				SELECT * FROM reviews 
				WHERE user_id = $1 AND course_id = $2 AND is_guided_feedback = true 
					AND triggered_at_percentage = $3 AND feedback_completed_at IS NULL
			`;
			
			const existingRes = await client.query(existingReviewSql, [userId, courseId, triggerPercentage]);
			
			let review;
			if (existingRes.rows.length > 0) {
				// Use existing incomplete review
				review = existingRes.rows[0];
			} else {
				// Create new guided feedback review
				// Note: We provide a placeholder rating of 1 for guided feedback reviews 
				// since they're created before the user provides their actual rating
				// The rating will be updated when the user completes the feedback
				const reviewSql = `
					INSERT INTO reviews (user_id, course_id, rating, is_guided_feedback, triggered_at_percentage)
					VALUES ($1, $2, $3, true, $4) RETURNING *
				`;
				
				const reviewRes = await client.query(reviewSql, [
					userId,
					courseId,
					1, // Placeholder rating (1-5 required) - will be updated by user
					triggerPercentage,
				]);
				review = reviewRes.rows[0];
			}

			// Get questions for this course
			const questionsSql = `
				SELECT * FROM course_feedback_questions 
				WHERE course_id = $1 AND is_active = true
				ORDER BY display_order ASC
			`;
			
			const questionsRes = await client.query(questionsSql, [courseId]);

			await client.query('COMMIT');

			const result = {
				review_id: review.id,
				questions: questionsRes.rows,
			};
			return result;
		} catch (error) {
			if (client) {
				try {
					if (client) await client.query('ROLLBACK').catch(() => {});
				} catch (rollbackError) {
					// Rollback failed, but we'll still throw the original error
				}
			}
			throw new Error(`Could not initiate guided feedback: ${error}`);
		} finally {
			client?.release();
		}
	}

	/**
	 * Submit feedback responses
	 */
	async submitFeedbackResponses(reviewId, responses, rating) {
		let client;
		try {
			client = await this.pool.connect();
			await client.query('BEGIN');

			// Get review and user info
			const reviewRes = await client.query(
				'SELECT user_id, course_id FROM reviews WHERE id = $1',
				[reviewId]
			);

			if (reviewRes.rows.length === 0) {
				throw new Error('Review not found');
			}

			const { user_id, course_id } = reviewRes.rows[0];

			// Insert responses
			for (const response of responses) {
				const responseSql = `
					INSERT INTO course_feedback_responses 
					(review_id, question_id, user_id, response_text, response_boolean, question_version)
					VALUES ($1, $2, $3, $4, $5, $6)
				`;

				// Get question version
				const questionRes = await client.query(
					'SELECT version FROM course_feedback_questions WHERE id = $1',
					[response.question_id]
				);

				await client.query(responseSql, [
					reviewId,
					response.question_id,
					user_id,
					response.response_text || null,
					response.response_boolean !== undefined
						? response.response_boolean
						: null,
					questionRes.rows[0].version,
				]);
			}

			// Update review with actual rating if provided
			if (rating !== undefined) {
				await client.query(
					'UPDATE reviews SET rating = $1, feedback_completed_at = CURRENT_TIMESTAMP WHERE id = $2',
					[rating, reviewId]
				);
			} else {
				// Mark feedback as completed without updating rating
				await client.query(
					'UPDATE reviews SET feedback_completed_at = CURRENT_TIMESTAMP WHERE id = $1',
					[reviewId]
				);
			}

			await client.query('COMMIT');
			return true;
		} catch (error) {
			if (client) await client.query('ROLLBACK').catch(() => {});
			throw new Error(`Could not submit feedback responses: ${error}`);
		} finally {
			client?.release();
		}
	}

	/**
	 * Get user's feedback responses for a review
	 */
	async getFeedbackResponses(reviewId) {
		try {
			const sql = `
				SELECT 
					r.*,
					q.question_text,
					q.question_type,
					q.display_order
				FROM course_feedback_responses r
				JOIN course_feedback_questions q ON r.question_id = q.id
				WHERE r.review_id = $1
				ORDER BY q.display_order ASC
			`;

			const res = await this.pool.query(sql, [reviewId]);
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get feedback responses: ${error}`);
		}
	}

	/**
	 * The hard gate: the lowest blocking trigger ("Block course progression")
	 * the student has reached (by lessons completed out of all the course's
	 * lessons) without finishing its feedback, or null. While one is pending
	 * they can't open or complete lessons they haven't done.
	 */
	async pendingBlocking(userId, courseId) {
		const res = await this.pool.query(
			`WITH p AS (
				SELECT COUNT(l.id) AS total, COUNT(ulp.id) FILTER (WHERE ulp.completed) AS done
				FROM modules m
				JOIN lessons l ON l.module_id = m.id
				LEFT JOIN user_lesson_progress ulp ON ulp.lesson_id = l.id AND ulp.user_id = $1
				WHERE m.course_id = $2
			)
			SELECT t.id, t.trigger_percentage
			FROM course_feedback_triggers t, p
			WHERE t.course_id = $2 AND t.is_active = true AND t.is_blocking = true AND p.total > 0
				AND t.trigger_percentage <= ROUND(p.done * 100.0 / p.total)
				AND NOT EXISTS (
					SELECT 1 FROM reviews r
					WHERE r.user_id = $1 AND r.course_id = $2 AND r.is_guided_feedback = true
						AND r.triggered_at_percentage = t.trigger_percentage AND r.feedback_completed_at IS NOT NULL
				)
			ORDER BY t.trigger_percentage ASC
			LIMIT 1`,
			[userId, courseId]
		);
		return res.rows[0] || null;
	}

	/** Lesson ids the student has completed in a course */
	async completedLessonIds(userId, courseId) {
		const res = await this.pool.query(
			`SELECT ulp.lesson_id FROM user_lesson_progress ulp
			 JOIN lessons l ON l.id = ulp.lesson_id JOIN modules m ON m.id = l.module_id
			 WHERE ulp.user_id = $1 AND m.course_id = $2 AND ulp.completed = true`,
			[userId, courseId]
		);
		return new Set(res.rows.map((r) => r.lesson_id));
	}

	/**
	 * Check if user has completed required feedback to continue
	 */
	async canUserProgress(userId, courseId, currentProgress) {
		try {
			const sql = `
				SELECT t.trigger_percentage, t.is_blocking,
					CASE WHEN r.feedback_completed_at IS NOT NULL THEN true ELSE false END as completed
				FROM course_feedback_triggers t
				LEFT JOIN reviews r ON r.user_id = $1 AND r.course_id = $2 
					AND r.is_guided_feedback = true AND r.triggered_at_percentage = t.trigger_percentage
					AND r.feedback_completed_at IS NOT NULL
				WHERE t.course_id = $2 AND t.is_active = true AND t.is_blocking = true
					AND t.trigger_percentage <= $3
			`;

			const res = await this.pool.query(sql, [userId, courseId, currentProgress]);

			// If any blocking trigger hasn't been completed, block progress
			for (const trigger of res.rows) {
				if (!trigger.completed) {
					return false;
				}
			}
			return true;
		} catch (error) {
			throw new Error(`Could not check if user can progress: ${error}`);
		}
	}

	// ========================
	// ANALYTICS
	// ========================

	/**
	 * Get aggregated responses for a course
	 */
	async getCourseResponseAnalytics(courseId) {
		try {
			const sql = `
				SELECT 
					q.id as question_id,
					q.question_text,
					q.question_type,
					COUNT(r.id) as total_responses,
					CASE 
						WHEN q.question_type = 'yes_no' THEN
							json_build_object(
								'yes', COUNT(r.id) FILTER (WHERE r.response_boolean = true),
								'no', COUNT(r.id) FILTER (WHERE r.response_boolean = false),
								'yes_percentage', ROUND((COUNT(r.id) FILTER (WHERE r.response_boolean = true) * 100.0 / NULLIF(COUNT(r.id), 0)), 1)
							)
						ELSE null
					END as boolean_stats,
					CASE 
						WHEN q.question_type = 'text' THEN
							array_agg(r.response_text ORDER BY r.created_at DESC) FILTER (WHERE r.response_text IS NOT NULL)
						ELSE null
					END as text_responses
				FROM course_feedback_questions q
				LEFT JOIN course_feedback_responses r ON q.id = r.question_id
				LEFT JOIN reviews rev ON r.review_id = rev.id
				WHERE q.course_id = $1 AND q.is_active = true
				GROUP BY q.id, q.question_text, q.question_type, q.display_order
				ORDER BY q.display_order ASC
			`;

			const res = await this.pool.query(sql, [courseId]);
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get response analytics: ${error}`);
		}
	}

	// ========================
	// FEATURED ANSWERS (course page quotes)
	// ========================

	/**
	 * Every written answer for a course, for the admin to pick quotes from
	 */
	async getCourseTextResponses(courseId) {
		try {
			const sql = `
				SELECT r.id, r.question_id, q.question_text, q.is_active AS question_is_active,
				       r.response_text, r.is_featured, r.created_at, u.name AS user_name
				FROM course_feedback_responses r
				JOIN course_feedback_questions q ON q.id = r.question_id
				JOIN users u ON u.id = r.user_id
				WHERE q.course_id = $1 AND q.question_type = 'text'
				  AND NULLIF(TRIM(r.response_text), '') IS NOT NULL
				ORDER BY q.display_order ASC, q.id ASC, r.created_at DESC
			`;
			const res = await this.pool.query(sql, [courseId]);
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get text responses: ${error}`);
		}
	}

	async setResponseFeatured(responseId, isFeatured) {
		try {
			const res = await this.pool.query(
				'UPDATE course_feedback_responses SET is_featured = $1 WHERE id = $2 RETURNING id, is_featured',
				[isFeatured, responseId]
			);
			return res.rows[0] || null;
		} catch (error) {
			throw new Error(`Could not update featured answer: ${error}`);
		}
	}

	async setFeaturedHeading(courseId, heading) {
		try {
			const res = await this.pool.query(
				'UPDATE courses SET featured_feedback_heading = $1 WHERE id = $2 RETURNING featured_feedback_heading',
				[heading, courseId]
			);
			return res.rows[0] || null;
		} catch (error) {
			throw new Error(`Could not update featured heading: ${error}`);
		}
	}

	/**
	 * Featured answers grouped by question, for the public course page.
	 * Names are reduced to first name + last initial.
	 */
	async getFeaturedFeedback(courseId) {
		try {
			const course = await this.pool.query(
				'SELECT featured_feedback_heading FROM courses WHERE id = $1',
				[courseId]
			);
			if (course.rows.length === 0) return null;

			const res = await this.pool.query(
				`SELECT q.id AS question_id, q.question_text,
				        json_agg(json_build_object('id', r.id, 'text', r.response_text, 'name', u.name)
				                 ORDER BY r.created_at DESC) AS responses
				 FROM course_feedback_responses r
				 JOIN course_feedback_questions q ON q.id = r.question_id
				 JOIN users u ON u.id = r.user_id
				 WHERE q.course_id = $1 AND r.is_featured
				   AND NULLIF(TRIM(r.response_text), '') IS NOT NULL
				 GROUP BY q.id, q.question_text, q.display_order
				 ORDER BY q.display_order ASC, q.id ASC`,
				[courseId]
			);

			const shortName = (name = '') => {
				const parts = name.trim().split(/\s+/).filter(Boolean);
				if (parts.length === 0) return 'A student';
				return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
			};

			return {
				heading: course.rows[0].featured_feedback_heading,
				questions: res.rows.map((q) => ({
					...q,
					responses: q.responses.map((r) => ({ ...r, name: shortName(r.name) })),
				})),
			};
		} catch (error) {
			throw new Error(`Could not get featured feedback: ${error}`);
		}
	}
}

/**
 * Validation schemas
 */
function validateQuestion(questionData) {
	const questionSchema = Joi.object({
		course_id: Joi.number().integer().positive().required(),
		question_text: Joi.string().min(1).max(1000).required(),
		question_type: Joi.string().valid('text', 'yes_no').required(),
		is_required: Joi.boolean().default(false),
		display_order: Joi.number().integer().min(1).required(),
		version: Joi.number().integer().min(1).default(1),
	});

	return questionSchema.validate(questionData);
}

function validateTrigger(triggerData) {
	const triggerSchema = Joi.object({
		course_id: Joi.number().integer().positive().required(),
		trigger_percentage: Joi.number().integer().min(0).max(100).required(),
		is_blocking: Joi.boolean().default(false),
	});

	return triggerSchema.validate(triggerData);
}

function validateResponse(responseData) {
	const responseSchema = Joi.object({
		question_id: Joi.number().integer().positive().required(),
		// Length is checked on the visible text (answers may be formatted HTML)
		response_text: Joi.string().max(20000).allow('', null),
		response_boolean: Joi.boolean().allow(null),
	}).xor('response_text', 'response_boolean'); // Must have one or the other

	return responseSchema.validate(responseData);
}

module.exports = {
	GuidedFeedbackStore,
	validateQuestion,
	validateTrigger,
	validateResponse,
};
