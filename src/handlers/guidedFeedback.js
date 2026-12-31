// handlers/guided-feedback.js
require('dotenv').config();
const {
	GuidedFeedbackStore,
	validateQuestion,
	validateTrigger,
	validateResponse,
} = require('../models/guidedFeedback');
const { authenticationToken, requireAdmin } = require('../middleware/auth');
const { cleanMemberText, richTextLength } = require('../utilis/richText');

/**
 * Guided Feedback Handlers - All business logic for guided feedback operations
 */

// ========================
// STUDENT FEEDBACK HANDLERS
// ========================

/**
 * Check if user should be prompted for feedback
 * GET /courses/:courseId/feedback/check?progress=40
 */
const checkFeedbackTrigger = async (req, res) => {
	try {
		const courseId = parseInt(req.params.courseId);
		const currentProgress = parseInt(req.query.progress);
		const userId = req.user.id;

		if (!currentProgress || currentProgress < 0 || currentProgress > 100) {
			return res
				.status(400)
				.json({ error: 'Valid progress percentage required (0-100)' });
		}

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const trigger = await store.shouldTriggerFeedback(
			userId,
			courseId,
			currentProgress
		);

		return res.status(200).json({
			should_trigger: !!trigger,
			trigger: trigger,
		});
	} catch (error) {
		console.error('Check feedback trigger error:', error);
		return res.status(500).json({ error: 'Failed to check feedback trigger' });
	}
};

/**
 * Initiate guided feedback session
 * POST /courses/:courseId/feedback/initiate
 */
const initiateFeedback = async (req, res) => {
	try {
		const courseId = parseInt(req.params.courseId);
		const { trigger_percentage } = req.body;
		const userId = req.user.id;

		if (
			!trigger_percentage ||
			trigger_percentage < 0 ||
			trigger_percentage > 100
		) {
			return res
				.status(400)
				.json({ error: 'Valid trigger percentage required' });
		}


		const store = new GuidedFeedbackStore(req.app.locals.pool);
		
		const feedback = await store.initiateFeedback(
			userId,
			courseId,
			trigger_percentage
		);

		return res.status(201).json({
			message: 'Feedback session initiated',
			review_id: feedback.review_id,
			questions: feedback.questions,
		});
	} catch (error) {
		console.error('Initiate feedback error:', error);
		return res.status(500).json({ error: 'Failed to initiate feedback' });
	}
};

// Feedback answers belong to the student who wrote the review (the admin can see all)
const ownsReview = async (pool, reviewId, user) => {
	const row = (await pool.query('SELECT user_id FROM reviews WHERE id = $1', [reviewId])).rows[0];
	return !!row && (user?.is_admin || row.user_id === user?.id);
};

/**
 * Submit feedback responses
 * POST /feedback/:reviewId/responses
 */
const submitFeedbackResponses = async (req, res) => {
	try {
		const reviewId = parseInt(req.params.reviewId);
		const { responses, rating } = req.body;

		if (!Array.isArray(responses)) {
			return res.status(400).json({ error: 'Responses array required' });
		}

		// Validate rating if provided
		if (rating !== undefined && (rating < 1 || rating > 5)) {
			return res.status(400).json({ error: 'Rating must be between 1 and 5' });
		}

		// Validate each response
		for (const response of responses) {
			const { error } = validateResponse(response);
			if (error) {
				return res
					.status(400)
					.json({ error: `Invalid response: ${error.details[0].message}` });
			}
		}

		if (!(await ownsReview(req.app.locals.pool, reviewId, req.user))) {
			return res.status(404).json({ error: 'Review not found' });
		}
		const pool = req.app.locals.pool;
		const review = (await pool.query('SELECT course_id, feedback_completed_at FROM reviews WHERE id = $1', [reviewId])).rows[0];
		if (review.feedback_completed_at) {
			return res.status(409).json({ error: 'This feedback was already sent. Thank you.' });
		}
		// The feedback opens the course again, so it has to be real: a rating,
		// and an answer to every required question of this course
		if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
			return res.status(400).json({ error: 'Please rate the course (1 to 5 stars).' });
		}
		const questions = (
			await pool.query(
				'SELECT id, question_text, question_type, is_required FROM course_feedback_questions WHERE course_id = $1 AND is_active = true',
				[review.course_id]
			)
		).rows;
		const byId = new Map(questions.map((q) => [q.id, q]));
		const cleaned = [];
		for (const r of responses) {
			const q = byId.get(Number(r.question_id));
			if (!q) return res.status(400).json({ error: 'That question is not part of this course.' });
			if (q.question_type === 'text') {
				const text = cleanMemberText(r.response_text);
				const length = richTextLength(text);
				if (length && length < 10) {
					return res.status(400).json({ error: `Please write at least 10 characters for: "${q.question_text}"` });
				}
				if (length > 2000) {
					return res.status(400).json({ error: `Please keep your answer under 2,000 characters for: "${q.question_text}"` });
				}
				if (length) cleaned.push({ question_id: q.id, response_text: text });
			} else if (typeof r.response_boolean === 'boolean') {
				cleaned.push({ question_id: q.id, response_boolean: r.response_boolean });
			}
		}
		const missing = questions.find((q) => q.is_required && !cleaned.some((c) => c.question_id === q.id));
		if (missing) return res.status(400).json({ error: `Please answer: "${missing.question_text}"` });
		const store = new GuidedFeedbackStore(pool);
		await store.submitFeedbackResponses(reviewId, cleaned, rating);

		return res.status(200).json({
			message: 'Feedback responses submitted successfully',
		});
	} catch (error) {
		console.error('Submit feedback responses error:', error);
		return res
			.status(500)
			.json({ error: 'Failed to submit feedback responses' });
	}
};

/**
 * Get user's feedback responses
 * GET /feedback/:reviewId/responses
 */
const getFeedbackResponses = async (req, res) => {
	try {
		const reviewId = parseInt(req.params.reviewId);
		if (!(await ownsReview(req.app.locals.pool, reviewId, req.user))) {
			return res.status(404).json({ error: 'Review not found' });
		}

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const responses = await store.getFeedbackResponses(reviewId);

		return res.status(200).json(responses);
	} catch (error) {
		console.error('Get feedback responses error:', error);
		return res.status(500).json({ error: 'Failed to get feedback responses' });
	}
};

/**
 * Check if user can progress in course
 * GET /courses/:courseId/progress/check?progress=80
 */
const checkCanProgress = async (req, res) => {
	try {
		const courseId = parseInt(req.params.courseId);
		const currentProgress = parseInt(req.query.progress);
		const userId = req.user.id;

		if (!currentProgress || currentProgress < 0 || currentProgress > 100) {
			return res
				.status(400)
				.json({ error: 'Valid progress percentage required (0-100)' });
		}

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const canProgress = await store.canUserProgress(
			userId,
			courseId,
			currentProgress
		);

		return res.status(200).json({
			can_progress: canProgress,
			message: canProgress
				? 'User can continue'
				: 'Required feedback must be completed before proceeding',
		});
	} catch (error) {
		console.error('Check can progress error:', error);
		return res
			.status(500)
			.json({ error: 'Failed to check progress permissions' });
	}
};

/**
 * Check if feedback should be triggered for user at current progress
 * GET /courses/:courseId/feedback/should-trigger?progress=50
 */
const shouldTriggerFeedback = async (req, res) => {
	try {
		const courseId = parseInt(req.params.courseId);
		const currentProgress = parseInt(req.query.progress);
		const userId = req.user.id;

		if (!currentProgress || currentProgress < 0 || currentProgress > 100) {
			return res
				.status(400)
				.json({ error: 'Valid progress percentage required (0-100)' });
		}

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const trigger = await store.shouldTriggerFeedback(
			userId,
			courseId,
			currentProgress
		);

		return res.status(200).json(trigger);
	} catch (error) {
		console.error('Should trigger feedback error:', error);
		return res
			.status(500)
			.json({ error: 'Failed to check feedback trigger' });
	}
};

// ========================
// ADMIN QUESTION MANAGEMENT
// ========================

/**
 * Get course questions (admin)
 * GET /admin/courses/:courseId/feedback/questions
 */
const getCourseQuestions = async (req, res) => {
	try {
		const courseId = parseInt(req.params.courseId);

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const questions = await store.getCourseQuestions(courseId);

		return res.status(200).json(questions);
	} catch (error) {
		console.error('Get course questions error:', error);
		return res.status(500).json({ error: 'Failed to get course questions' });
	}
};

/**
 * Create new question (admin)
 * POST /admin/courses/:courseId/feedback/questions
 */
const createQuestion = async (req, res) => {
	try {
		const courseId = parseInt(req.params.courseId);
		const questionData = {
			course_id: courseId,
			question_text: req.body.question_text,
			question_type: req.body.question_type,
			is_required: req.body.is_required,
			display_order: req.body.display_order,
			version: req.body.version,
		};

		const { error } = validateQuestion(questionData);
		if (error) {
			return res.status(400).json({ error: error.details[0].message });
		}

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const question = await store.createQuestion(questionData);

		return res.status(201).json({
			message: 'Question created successfully',
			question: question,
		});
	} catch (error) {
		console.error('Create question error:', error);
		return res.status(500).json({ error: 'Failed to create question' });
	}
};

/**
 * Update question (creates new version) (admin)
 * PUT /admin/feedback/questions/:id
 */
const updateQuestion = async (req, res) => {
	try {
		const questionId = parseInt(req.params.id);
		const questionData = {
			question_text: req.body.question_text,
			question_type: req.body.question_type,
			is_required: req.body.is_required,
			display_order: req.body.display_order,
		};

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const question = await store.updateQuestion(questionId, questionData);

		return res.status(200).json({
			message: 'Question updated successfully (new version created)',
			question: question,
		});
	} catch (error) {
		console.error('Update question error:', error);
		if (error.message.includes('not found')) {
			return res.status(404).json({ error: 'Question not found' });
		}
		return res.status(500).json({ error: 'Failed to update question' });
	}
};

/**
 * Delete question (admin)
 * DELETE /admin/feedback/questions/:id
 */
const deleteQuestion = async (req, res) => {
	try {
		const questionId = parseInt(req.params.id);

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const question = await store.deleteQuestion(questionId);

		if (!question) {
			return res.status(404).json({ error: 'Question not found' });
		}

		return res.status(200).json({
			message: 'Question deleted successfully',
			question: question,
		});
	} catch (error) {
		console.error('Delete question error:', error);
		return res.status(500).json({ error: 'Failed to delete question' });
	}
};

// ========================
// ADMIN TRIGGER MANAGEMENT
// ========================

/**
 * Get course triggers (admin)
 * GET /admin/courses/:courseId/feedback/triggers
 */
const getCourseTriggers = async (req, res) => {
	try {
		const courseId = parseInt(req.params.courseId);

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const triggers = await store.getCourseTriggers(courseId);

		return res.status(200).json(triggers);
	} catch (error) {
		console.error('Get course triggers error:', error);
		return res.status(500).json({ error: 'Failed to get course triggers' });
	}
};

/**
 * Create trigger (admin)
 * POST /admin/courses/:courseId/feedback/triggers
 */
const createTrigger = async (req, res) => {
	try {
		const courseId = parseInt(req.params.courseId);
		const triggerData = {
			course_id: courseId,
			trigger_percentage: req.body.trigger_percentage,
			is_blocking: req.body.is_blocking,
		};

		const { error } = validateTrigger(triggerData);
		if (error) {
			return res.status(400).json({ error: error.details[0].message });
		}

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const trigger = await store.createTrigger(triggerData);

		return res.status(201).json({
			message: 'Trigger created successfully',
			trigger: trigger,
		});
	} catch (error) {
		console.error('Create trigger error:', error);
		if (error.message.includes('unique_course_trigger_percentage')) {
			return res
				.status(400)
				.json({ error: 'Trigger percentage already exists for this course' });
		}
		return res.status(500).json({ error: 'Failed to create trigger' });
	}
};

/**
 * Update trigger (admin)
 * PUT /admin/feedback/triggers/:id
 */
const updateTrigger = async (req, res) => {
	try {
		const triggerId = parseInt(req.params.id);
		const triggerData = {
			trigger_percentage: req.body.trigger_percentage,
			is_blocking: req.body.is_blocking,
		};

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const trigger = await store.updateTrigger(triggerId, triggerData);

		if (!trigger) {
			return res.status(404).json({ error: 'Trigger not found' });
		}

		return res.status(200).json({
			message: 'Trigger updated successfully',
			trigger: trigger,
		});
	} catch (error) {
		console.error('Update trigger error:', error);
		return res.status(500).json({ error: 'Failed to update trigger' });
	}
};

/**
 * Delete trigger (admin)
 * DELETE /admin/feedback/triggers/:id
 */
const deleteTrigger = async (req, res) => {
	try {
		const triggerId = parseInt(req.params.id);

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const trigger = await store.deleteTrigger(triggerId);

		if (!trigger) {
			return res.status(404).json({ error: 'Trigger not found' });
		}

		return res.status(200).json({
			message: 'Trigger deleted successfully',
			trigger: trigger,
		});
	} catch (error) {
		console.error('Delete trigger error:', error);
		return res.status(500).json({ error: 'Failed to delete trigger' });
	}
};

// ========================
// ADMIN ANALYTICS
// ========================

/**
 * Get course response analytics (admin)
 * GET /admin/courses/:courseId/feedback/analytics
 */
const getCourseResponseAnalytics = async (req, res) => {
	try {
		const courseId = parseInt(req.params.courseId);

		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const analytics = await store.getCourseResponseAnalytics(courseId);

		return res.status(200).json(analytics);
	} catch (error) {
		console.error('Get course response analytics error:', error);
		return res.status(500).json({ error: 'Failed to get response analytics' });
	}
};

// ========================
// FEATURED ANSWERS (course page quotes)
// ========================

/**
 * Written answers to pick quotes from
 * GET /admin/courses/:courseId/feedback/responses
 */
const getCourseTextResponses = async (req, res) => {
	try {
		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const responses = await store.getCourseTextResponses(parseInt(req.params.courseId));
		return res.status(200).json(responses);
	} catch (error) {
		console.error('Get course text responses error:', error);
		return res.status(500).json({ error: 'Failed to get responses' });
	}
};

/**
 * Show or hide one answer on the course page
 * PUT /admin/feedback/responses/:id/featured
 */
const setResponseFeatured = async (req, res) => {
	try {
		if (typeof req.body?.is_featured !== 'boolean') {
			return res.status(400).json({ error: 'is_featured must be true or false' });
		}
		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const updated = await store.setResponseFeatured(parseInt(req.params.id), req.body.is_featured);
		if (!updated) {
			return res.status(404).json({ error: 'Response not found' });
		}
		return res.status(200).json(updated);
	} catch (error) {
		console.error('Set featured response error:', error);
		return res.status(500).json({ error: 'Failed to update response' });
	}
};

/**
 * Heading for the course page quotes (blank resets to the default)
 * PUT /admin/courses/:courseId/feedback/featured-heading
 */
const setFeaturedHeading = async (req, res) => {
	try {
		const heading = typeof req.body?.heading === 'string' ? req.body.heading.trim() : '';
		if (heading.length > 150) {
			return res.status(400).json({ error: 'Heading must be 150 characters or fewer' });
		}
		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const updated = await store.setFeaturedHeading(parseInt(req.params.courseId), heading || null);
		if (!updated) {
			return res.status(404).json({ error: 'Course not found' });
		}
		return res.status(200).json(updated);
	} catch (error) {
		console.error('Set featured heading error:', error);
		return res.status(500).json({ error: 'Failed to update heading' });
	}
};

/**
 * Quotes shown on the course page
 * GET /courses/:courseId/featured-feedback
 */
const getFeaturedFeedback = async (req, res) => {
	try {
		const store = new GuidedFeedbackStore(req.app.locals.pool);
		const featured = await store.getFeaturedFeedback(parseInt(req.params.courseId));
		if (!featured) {
			return res.status(404).json({ error: 'Course not found' });
		}
		return res.status(200).json(featured);
	} catch (error) {
		console.error('Get featured feedback error:', error);
		return res.status(500).json({ error: 'Failed to get featured feedback' });
	}
};

/**
 * Guided Feedback route handler - manages all guided feedback endpoints
 */
const guided_feedback_route = (app) => {
	// Student feedback routes (authentication required)
	app.get(
		'/courses/:courseId/feedback/check',
		authenticationToken,
		checkFeedbackTrigger
	);
	app.post(
		'/courses/:courseId/feedback/initiate',
		authenticationToken,
		initiateFeedback
	);
	app.post(
		'/feedback/:reviewId/responses',
		authenticationToken,
		submitFeedbackResponses
	);
	app.get(
		'/feedback/:reviewId/responses',
		authenticationToken,
		getFeedbackResponses
	);
	app.get(
		'/courses/:courseId/progress/check',
		authenticationToken,
		checkCanProgress
	);
	app.get(
		'/courses/:courseId/feedback/should-trigger',
		authenticationToken,
		shouldTriggerFeedback
	);

	// Admin question management routes
	app.get(
		'/admin/courses/:courseId/feedback/questions',
		authenticationToken,
		requireAdmin,
		getCourseQuestions
	);
	app.post(
		'/admin/courses/:courseId/feedback/questions',
		authenticationToken,
		requireAdmin,
		createQuestion
	);
	app.put(
		'/admin/feedback/questions/:id',
		authenticationToken,
		requireAdmin,
		updateQuestion
	);
	app.delete(
		'/admin/feedback/questions/:id',
		authenticationToken,
		requireAdmin,
		deleteQuestion
	);

	// Admin trigger management routes
	app.get(
		'/admin/courses/:courseId/feedback/triggers',
		authenticationToken,
		requireAdmin,
		getCourseTriggers
	);
	app.post(
		'/admin/courses/:courseId/feedback/triggers',
		authenticationToken,
		requireAdmin,
		createTrigger
	);
	app.put(
		'/admin/feedback/triggers/:id',
		authenticationToken,
		requireAdmin,
		updateTrigger
	);
	app.delete(
		'/admin/feedback/triggers/:id',
		authenticationToken,
		requireAdmin,
		deleteTrigger
	);

	// Admin analytics routes
	app.get(
		'/admin/courses/:courseId/feedback/analytics',
		authenticationToken,
		requireAdmin,
		getCourseResponseAnalytics
	);

	// Course page quotes
	app.get('/courses/:courseId/featured-feedback', getFeaturedFeedback);
	app.get(
		'/admin/courses/:courseId/feedback/responses',
		authenticationToken,
		requireAdmin,
		getCourseTextResponses
	);
	app.put(
		'/admin/feedback/responses/:id/featured',
		authenticationToken,
		requireAdmin,
		setResponseFeatured
	);
	app.put(
		'/admin/courses/:courseId/feedback/featured-heading',
		authenticationToken,
		requireAdmin,
		setFeaturedHeading
	);
};

module.exports = guided_feedback_route;
