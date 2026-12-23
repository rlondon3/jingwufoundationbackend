// handlers/classes.js
require('dotenv').config();
const { ClassesStore, validateClass, CLASS_DOCUMENTS, CLASS_DESCRIPTION_MAX } = require('../models/class');

/**
 * Class descriptions come from the text editor: clean the HTML (older,
 * plain-text descriptions pass through as text) and cap the visible text.
 * Returns an error message, or null after updating body.description.
 */
const prepareClassDescription = (body) => {
	if (typeof body?.description !== 'string' || !body.description.trim()) return null;
	const html = cleanRichText(body.description);
	if (isEmptyRichText(html)) {
		body.description = '';
		return null;
	}
	const textLength = richTextLength(html);
	if (textLength > CLASS_DESCRIPTION_MAX) {
		return `Description can be at most ${CLASS_DESCRIPTION_MAX} characters (it has ${textLength})`;
	}
	body.description = html;
	return null;
};
const { cleanRichText, isEmptyRichText, richTextLength } = require('../utilis/richText');
const {
	authenticationToken,
	authenticateUserId,
	requireAdmin,
} = require('../middleware/auth');

/**
 * Classes Handlers - All business logic for in-person class operations
 */

// ========================
// PUBLIC CLASS HANDLERS
// ========================

/**
 * Get all published classes
 * GET /classes
 */
const getPublishedClasses = async (req, res) => {
	try {
		const store = new ClassesStore(req.app.locals.pool);
		const classes = await store.getPublishedClasses();
		return res.status(200).json(classes);
	} catch (error) {
		console.error('Get published classes error:', error);
		return res.status(500).json({ error: 'Failed to retrieve classes' });
	}
};

/**
 * Get single class details
 * GET /classes/:id
 */
const getClass = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);
		const store = new ClassesStore(req.app.locals.pool);
		const classInfo = await store.getClass(classId);

		if (!classInfo) {
			return res.status(404).json({ error: 'Class not found' });
		}

		// Only show published classes to non-admin users
		if (!classInfo.is_published && !req.user?.is_admin) {
			return res.status(404).json({ error: 'Class not found' });
		}

		return res.status(200).json(classInfo);
	} catch (error) {
		console.error('Get class error:', error);
		return res.status(500).json({ error: 'Failed to retrieve class' });
	}
};

// ========================
// USER CLASS HANDLERS
// ========================

/**
 * Get user's enrolled classes
 * GET /users/:userId/classes
 */
const getUserClasses = async (req, res) => {
	try {
		const userId = parseInt(req.params.userId);
		const store = new ClassesStore(req.app.locals.pool);
		const classes = await store.getUserClasses(userId);

		return res.status(200).json(classes);
	} catch (error) {
		console.error('Get user classes error:', error);
		return res.status(500).json({ error: 'Failed to retrieve user classes' });
	}
};

/**
 * Get user's waitlisted classes
 * GET /users/:userId/classes/waitlist
 */
const getUserWaitlist = async (req, res) => {
	try {
		const userId = parseInt(req.params.userId);
		const store = new ClassesStore(req.app.locals.pool);
		const waitlist = await store.getUserWaitlist(userId);

		return res.status(200).json(waitlist);
	} catch (error) {
		console.error('Get user waitlist error:', error);
		return res.status(500).json({ error: 'Failed to retrieve waitlist' });
	}
};

/**
 * Enroll user in class
 * POST /classes/:id/enroll
 */
const enrollInClass = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);
		const userId = req.user.id;

		// Members join free, published classes here; paid classes go through
		// checkout, and the admin adds people from the dashboard
		if (!req.user.is_admin) {
			const cls = (
				await req.app.locals.pool.query('SELECT price, is_published FROM classes WHERE id = $1', [classId])
			).rows[0];
			if (!cls || !cls.is_published) return res.status(404).json({ error: 'Class not found' });
			if (Number(cls.price) > 0) {
				return res.status(402).json({ error: 'This class needs to be purchased before you can join.' });
			}
		}

		const store = new ClassesStore(req.app.locals.pool);
		const result = await store.enrollInClass(userId, classId);

		if (result.status === 'enrolled') {
			return res.status(201).json(result);
		} else if (result.status === 'waitlisted') {
			return res.status(202).json(result); // 202 Accepted
		}
	} catch (error) {
		console.error('Enroll in class error:', error);
		if (error.message.includes('already enrolled')) {
			return res.status(400).json({ error: error.message });
		}
		if (error.message.includes('Class is full')) {
			return res.status(409).json({ error: error.message }); // 409 Conflict
		}
		return res.status(500).json({ error: 'Failed to enroll in class' });
	}
};

/**
 * Remove user from class
 * DELETE /classes/:id/enroll
 */
const removeFromClass = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);
		const userId = req.user.id;

		const store = new ClassesStore(req.app.locals.pool);
		const result = await store.removeFromClass(userId, classId);

		return res.status(200).json({
			message: 'Successfully removed from class',
			result: result,
		});
	} catch (error) {
		console.error('Remove from class error:', error);
		return res.status(500).json({ error: 'Failed to remove from class' });
	}
};

// ========================
// ADMIN CLASS HANDLERS
// ========================

/**
 * Get all classes (admin view)
 * GET /admin/classes
 */
const getAllClasses = async (req, res) => {
	try {
		const store = new ClassesStore(req.app.locals.pool);
		const classes = await store.getAllClasses();
		return res.status(200).json(classes);
	} catch (error) {
		console.error('Get all classes error:', error);
		return res.status(500).json({ error: 'Failed to retrieve all classes' });
	}
};

/**
 * Create new class (admin)
 * POST /admin/classes
 */
const createClass = async (req, res) => {
	try {
		// Validate class data
		const { error } = validateClass(req.body);
		if (error) {
			return res.status(400).json({ error: error.details[0].message });
		}
		const descriptionError = prepareClassDescription(req.body);
		if (descriptionError) return res.status(400).json({ error: descriptionError });

		const store = new ClassesStore(req.app.locals.pool);
		const newClass = await store.createClass(req.body);

		return res.status(201).json({
			message: 'Class created successfully',
			class: newClass,
		});
	} catch (error) {
		console.error('Create class error:', error);
		return res.status(500).json({ error: 'Failed to create class' });
	}
};

/**
 * Update existing class (admin)
 * PUT /admin/classes/:id
 */
const updateClass = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);

		// Validate class data
		const { error } = validateClass(req.body);
		if (error) {
			return res.status(400).json({ error: error.details[0].message });
		}
		const descriptionError = prepareClassDescription(req.body);
		if (descriptionError) return res.status(400).json({ error: descriptionError });

		const store = new ClassesStore(req.app.locals.pool);
		const updatedClass = await store.updateClass(req.body, classId);

		if (!updatedClass) {
			return res.status(404).json({ error: 'Class not found' });
		}

		return res.status(200).json({
			message: 'Class updated successfully',
			class: updatedClass,
		});
	} catch (error) {
		console.error('Update class error:', error);
		return res.status(500).json({ error: 'Failed to update class' });
	}
};

/**
 * Delete class (admin)
 * DELETE /admin/classes/:id
 */
const deleteClass = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);
		const store = new ClassesStore(req.app.locals.pool);
		const deletedClass = await store.deleteClass(classId);

		if (!deletedClass) {
			return res.status(404).json({ error: 'Class not found' });
		}

		return res.status(200).json({
			message: 'Class deleted successfully',
			class: deletedClass,
		});
	} catch (error) {
		console.error('Delete class error:', error);
		return res.status(500).json({ error: 'Failed to delete class' });
	}
};

/**
 * Get class enrollments (admin)
 * GET /admin/classes/:id/enrollments
 */
const getClassEnrollments = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);
		const store = new ClassesStore(req.app.locals.pool);
		const enrollments = await store.getClassEnrollments(classId);

		return res.status(200).json(enrollments);
	} catch (error) {
		console.error('Get class enrollments error:', error);
		return res.status(500).json({ error: 'Failed to get class enrollments' });
	}
};

/**
 * Get class waitlist (admin)
 * GET /admin/classes/:id/waitlist
 */
const getClassWaitlist = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);
		const store = new ClassesStore(req.app.locals.pool);
		const waitlist = await store.getClassWaitlist(classId);

		return res.status(200).json(waitlist);
	} catch (error) {
		console.error('Get class waitlist error:', error);
		return res.status(500).json({ error: 'Failed to get class waitlist' });
	}
};

/**
 * Manually enroll user in class (admin)
 * POST /admin/classes/:id/enroll/:userId
 */
const adminEnrollUser = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);
		const userId = parseInt(req.params.userId);

		const store = new ClassesStore(req.app.locals.pool);
		const result = await store.enrollInClass(userId, classId);

		return res.status(201).json({
			message: 'User enrolled successfully',
			result: result,
		});
	} catch (error) {
		console.error('Admin enroll user error:', error);
		return res.status(500).json({ error: 'Failed to enroll user' });
	}
};

/**
 * Manually remove user from class (admin)
 * DELETE /admin/classes/:id/enroll/:userId
 */
const adminRemoveUser = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);
		const userId = parseInt(req.params.userId);

		const store = new ClassesStore(req.app.locals.pool);
		const result = await store.removeFromClass(userId, classId);

		return res.status(200).json({
			message: 'User removed successfully',
			result: result,
		});
	} catch (error) {
		console.error('Admin remove user error:', error);
		return res.status(500).json({ error: 'Failed to remove user' });
	}
};

/**
 * Get class statistics (admin)
 * GET /admin/classes/stats
 */
const getClassStats = async (req, res) => {
	try {
		const store = new ClassesStore(req.app.locals.pool);
		const stats = await store.getClassStats();

		return res.status(200).json(stats);
	} catch (error) {
		console.error('Get class stats error:', error);
		return res.status(500).json({ error: 'Failed to get class statistics' });
	}
};

/**
 * Get upcoming classes (admin)
 * GET /admin/classes/upcoming?limit=10
 */
const getUpcomingClasses = async (req, res) => {
	try {
		const limit = parseInt(req.query.limit) || 10;

		if (limit > 100) {
			return res.status(400).json({ error: 'Limit cannot exceed 100' });
		}

		const store = new ClassesStore(req.app.locals.pool);
		const classes = await store.getUpcomingClasses(limit);

		return res.status(200).json(classes);
	} catch (error) {
		console.error('Get upcoming classes error:', error);
		return res.status(500).json({ error: 'Failed to get upcoming classes' });
	}
};

/**
 * Update class status (admin)
 * PUT /admin/classes/:id/status
 */
const updateClassStatus = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);
		const { status } = req.body;

		if (
			!status ||
			!['draft', 'published', 'cancelled', 'completed'].includes(status)
		) {
			return res.status(400).json({ error: 'Valid status is required' });
		}

		const store = new ClassesStore(req.app.locals.pool);
		const classData = await store.updateClassStatus(classId, status);

		if (!classData) {
			return res.status(404).json({ error: 'Class not found' });
		}

		return res.status(200).json({
			message: 'Class status updated successfully',
			class: classData,
		});
	} catch (error) {
		console.error('Update class status error:', error);
		return res.status(500).json({ error: 'Failed to update class status' });
	}
};

/**
 * Register interest in class (public, no auth required)
 * POST /classes/:id/interest
 */
const registerInterest = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);
		const { name, email, phone } = req.body;

		// Basic validation
		if (!name || !email) {
			return res.status(400).json({ error: 'Name and email are required' });
		}

		// Email validation
		const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
		if (!emailRegex.test(email)) {
			return res.status(400).json({ error: 'Valid email is required' });
		}

		const store = new ClassesStore(req.app.locals.pool);
		const result = await store.addInterest(classId, { name, email, phone });

		return res.status(201).json(result);
	} catch (error) {
		console.error('Register interest error:', error);
		if (error.message.includes('already registered interest')) {
			return res.status(400).json({ error: error.message });
		}
		if (error.message.includes('Class not found')) {
			return res.status(404).json({ error: error.message });
		}
		return res.status(500).json({ error: 'Failed to register interest' });
	}
};

/**
 * Get class interest and waitlist (admin)
 * GET /admin/classes/:id/interest
 */
const getClassInterest = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);
		const store = new ClassesStore(req.app.locals.pool);
		const interest = await store.getClassInterest(classId);

		return res.status(200).json(interest);
	} catch (error) {
		console.error('Get class interest error:', error);
		return res.status(500).json({ error: 'Failed to get class interest' });
	}
};

/**
 * Convert interest to waitlist (admin)
 * PUT /admin/classes/interest/:id/convert
 */
const convertInterestToWaitlist = async (req, res) => {
	try {
		const interestId = parseInt(req.params.id);
		const store = new ClassesStore(req.app.locals.pool);
		const result = await store.convertInterestToWaitlist(interestId);

		return res.status(200).json({
			message: 'Interest converted to waitlist successfully',
			entry: result,
		});
	} catch (error) {
		console.error('Convert interest error:', error);
		return res.status(500).json({ error: 'Failed to convert interest' });
	}
};

/**
 * Remove interest entry (admin)
 * DELETE /admin/classes/interest/:id
 */
const removeInterest = async (req, res) => {
	try {
		const interestId = parseInt(req.params.id);
		const store = new ClassesStore(req.app.locals.pool);
		const result = await store.removeInterest(interestId);

		return res.status(200).json({
			message: 'Interest removed successfully',
			entry: result,
		});
	} catch (error) {
		console.error('Remove interest error:', error);
		return res.status(500).json({ error: 'Failed to remove interest' });
	}
};

/**
 * Admin enroll student manually (admin)
 * POST /admin/classes/:id/enroll/manual
 */
const adminEnrollStudent = async (req, res) => {
	try {
		const classId = parseInt(req.params.id);
		const { name, email, phone, notes } = req.body;

		if (!name || !email) {
			return res.status(400).json({ error: 'Name and email are required' });
		}

		const store = new ClassesStore(req.app.locals.pool);
		const result = await store.adminEnrollStudent(classId, {
			name,
			email,
			phone: phone || null,
			notes: notes || null,
		});

		return res.status(200).json({
			message: 'Student enrolled successfully',
			enrollment: result,
		});
	} catch (error) {
		console.error('Admin enroll student error:', error);
		return res.status(500).json({ error: 'Failed to enroll student' });
	}
};

/**
 * Create or replace one of a class's documents (syllabus, grading rubric):
 * formatted text from the editor, cleaned before saving. Empty is refused:
 * delete it instead.
 * PUT /admin/classes/:id/:kind  { content }  (syllabus also accepts { syllabus })
 */
const saveClassDocument = (kind) => async (req, res) => {
	const { name } = CLASS_DOCUMENTS[kind];
	try {
		const id = parseInt(req.params.id);
		if (!id) return res.status(400).json({ error: 'Invalid class' });
		const raw = req.body?.content ?? req.body?.[CLASS_DOCUMENTS[kind].column];
		if (typeof raw !== 'string') return res.status(400).json({ error: `Send the ${name} as text` });
		if (raw.length > 500000) return res.status(400).json({ error: `The ${name} is too long` });
		const html = cleanRichText(raw);
		if (isEmptyRichText(html)) {
			return res.status(400).json({ error: `The ${name} is empty. To remove it, use Delete.` });
		}
		const saved = await new ClassesStore(req.app.locals.pool).setDocument(id, kind, html);
		if (!saved) return res.status(404).json({ error: 'Class not found' });
		return res.status(200).json(saved);
	} catch (error) {
		console.error(`Save ${name} error:`, error);
		return res.status(500).json({ error: `Failed to save the ${name}` });
	}
};

/**
 * Remove one of a class's documents
 * DELETE /admin/classes/:id/:kind
 */
const deleteClassDocument = (kind) => async (req, res) => {
	const { name } = CLASS_DOCUMENTS[kind];
	try {
		const id = parseInt(req.params.id);
		if (!id) return res.status(400).json({ error: 'Invalid class' });
		const saved = await new ClassesStore(req.app.locals.pool).setDocument(id, kind, null);
		if (!saved) return res.status(404).json({ error: 'Class not found' });
		return res.status(200).json(saved);
	} catch (error) {
		console.error(`Delete ${name} error:`, error);
		return res.status(500).json({ error: `Failed to delete the ${name}` });
	}
};

/**
 * Classes route handler - manages all in-person class endpoints
 */
const classes_route = (app) => {
	// Public routes (no authentication required)
	app.get('/classes', getPublishedClasses);

	// Public route with optional authentication (for view access control)
	app.get(
		'/classes/:id',
		(req, res, next) => {
			// Try to authenticate but don't require it
			const authHeader = req.headers.authorization;
			if (authHeader && authHeader.startsWith('Bearer ')) {
				authenticationToken(req, res, next);
			} else {
				next();
			}
		},
		getClass
	);

	// User class routes (authentication required)
	app.get('/users/:userId/classes', authenticateUserId, getUserClasses);
	app.get(
		'/users/:userId/classes/waitlist',
		authenticateUserId,
		getUserWaitlist
	);
	app.post('/classes/:id/enroll', authenticationToken, enrollInClass);
	app.delete('/classes/:id/enroll', authenticationToken, removeFromClass);

	// Admin routes (admin authentication required)
	app.get('/admin/classes', authenticationToken, requireAdmin, getAllClasses);
	app.post('/admin/classes', authenticationToken, requireAdmin, createClass);
	app.put('/admin/classes/:id', authenticationToken, requireAdmin, updateClass);
	// Grading rubric (/admin/classes/:id/grading-rubric). Syllabi are linked in admin > Syllabus.
	for (const kind of Object.keys(CLASS_DOCUMENTS).filter((k) => !CLASS_DOCUMENTS[k].linked)) {
		app.put(`/admin/classes/:id/${kind}`, authenticationToken, requireAdmin, saveClassDocument(kind));
		app.delete(`/admin/classes/:id/${kind}`, authenticationToken, requireAdmin, deleteClassDocument(kind));
	}
	app.delete(
		'/admin/classes/:id',
		authenticationToken,
		requireAdmin,
		deleteClass
	);
	app.get(
		'/admin/classes/stats',
		authenticationToken,
		requireAdmin,
		getClassStats
	);
	app.get(
		'/admin/classes/upcoming',
		authenticationToken,
		requireAdmin,
		getUpcomingClasses
	);
	app.get(
		'/admin/classes/:id/enrollments',
		authenticationToken,
		requireAdmin,
		getClassEnrollments
	);
	app.put(
		'/admin/classes/:id/status',
		authenticationToken,
		requireAdmin,
		updateClassStatus
	);
	app.post(
		'/admin/classes/:id/enroll/manual',
		authenticationToken,
		requireAdmin,
		adminEnrollStudent
	);
	app.post('/classes/:id/interest', registerInterest);

	app.get(
		'/admin/classes/:id/interest',
		authenticationToken,
		requireAdmin,
		getClassInterest
	);
	app.put(
		'/admin/classes/interest/:id/convert',
		authenticationToken,
		requireAdmin,
		convertInterestToWaitlist
	);
	app.delete(
		'/admin/classes/interest/:id',
		authenticationToken,
		requireAdmin,
		removeInterest
	);
};

module.exports = classes_route;
