// handlers/courses.js
require('dotenv').config();
const {
	CourseStore,
	validateCourse,
	validateModule,
	validateLesson,
} = require('../models/course');
const {
	authenticationToken,
	requireAdmin,
	optionalAuth,
} = require('../middleware/auth');
const { UserStore } = require('../models/user');
const { MembershipStore, lessonClosed } = require('../models/membership');
const { GuidedFeedbackStore } = require('../models/guidedFeedback');
const { syncSharedArticle } = require('../utilis/sharedArticles');
const {
	prepareLessonVideoLater,
	prepareAllLessonVideos,
	withPlayLinks,
	copiesFor,
	destroyQuietly,
} = require('../utilis/lessonVideos');
const {
	LAUNCH_CODE_PATTERN,
	getLaunchCode,
	hasLaunchCode,
	setLaunchCode,
} = require('../utilis/courseLaunchCode');

/**
 * Take launch_code out of a course body (it lives in its own table).
 * Returns { body, launchCode, error }; launchCode is undefined when absent.
 */
const splitLaunchCode = (input) => {
	const { launch_code, ...body } = input || {};
	if (launch_code === undefined) return { body };
	const code = launch_code === null ? '' : String(launch_code).trim();
	if (code && !LAUNCH_CODE_PATTERN.test(code)) {
		return { body, error: 'Launch code can only use letters, numbers, - and _' };
	}
	return { body, launchCode: code };
};

/**
 * Course Handlers - All business logic for course operations
 */

// ========================
// COURSE HANDLERS
// ========================

/**
 * Get all published courses
 * GET /courses
 */

/** The school's time zone: release dates are midnight here */
const SCHOOL_TIME_ZONE = 'America/Los_Angeles';

/**
 * Publish every Coming soon course (courses only, never a Series) whose
 * release date has arrived in the school's time zone. Returns those published.
 */
const publishDueCourses = async (pool) => {
	const res = await pool.query(
		`UPDATE courses SET is_published = TRUE, coming_soon = FALSE, updated_at = NOW()
		 WHERE NOT is_series AND coming_soon AND NOT is_published AND release_date IS NOT NULL
		   AND release_date <= (NOW() AT TIME ZONE $1)::date
		 RETURNING id, title`,
		[SCHOOL_TIME_ZONE]
	);
	for (const c of res.rows) console.log(`Released on schedule: course ${c.id} "${c.title}"`);
	return res.rows;
};

const { playUrl, linkHours } = require('../utilis/cloudinaryPrivate');

const courses_route = (app) => {
	// Private copies of lesson videos: catch up shortly after start, then hourly
	if (process.env.NODE_ENV !== 'test') {
		const sweep = () =>
			prepareAllLessonVideos(app.locals.pool).catch((err) => console.error('Lesson video sweep failed:', err.message));
		setTimeout(sweep, 90 * 1000).unref();
		setInterval(sweep, 60 * 60 * 1000).unref();
	}

	// Large private videos: converted to web-ready copies that start quickly (one at a time)
	if (process.env.NODE_ENV !== 'test') {
		const { makeVideosWebReady } = require('../utilis/webVideos');
		const convert = () =>
			makeVideosWebReady(app.locals.pool).catch((err) => console.error('Web-ready video sweep failed:', err.message));
		setTimeout(convert, 3 * 60 * 1000).unref();
		setInterval(convert, 60 * 60 * 1000).unref();
	}

	// A Coming soon course (not a Series) with a release date: published automatically at midnight
	// (Pacific, the school's time) on that date. Checked every minute, and at
	// start, so a date that passed while the server was down still publishes.
	if (process.env.NODE_ENV !== 'test') {
		const release = () =>
			publishDueCourses(app.locals.pool).catch((err) => console.error('Scheduled course release failed:', err.message));
		setTimeout(release, 20 * 1000).unref();
		setInterval(release, 60 * 1000).unref();
	}

	const pool = app.locals.pool;
	const store = new CourseStore(pool);

	/** A Series just published or changed: members get it right away */
	const syncMembers = (pool, course) => {
		if (!course?.is_series) return;
		new MembershipStore(pool).syncAll().catch((err) => console.error('Membership sync after course save failed:', err.message));
	};

	/** Lesson videos and text only for admins and students with an active enrollment */
	const hideContent = (l) => (l ? { ...l, content_url: null, content_text: null } : l);

	/**
	 * A lesson closed to this student stays an outline, marked locked, with why:
	 * scheduled (opens_at), a module the monthly Pass hasn't released yet, or
	 * released after they switched away from this Series (after_switch).
	 * gate: from MembershipStore.lessonGate (null: only the schedule applies).
	 */
	const lockClosed = (gate, l) => {
		const why = lessonClosed(gate, l);
		if (!why) return l;
		return {
			...hideContent(l),
			locked: true,
			...(why === 'scheduled' && { opens_at: l.publish_at }),
			...(why === 'switched' && { after_switch: true }),
		};
	};

	/**
	 * Guided feedback that blocks progress ("Block course progression"), reached
	 * and not given: { trigger_percentage, done: completed lesson ids }, or null
	 */
	const pendingFeedback = async (pool, userId, courseId) => {
		const store = new GuidedFeedbackStore(pool);
		const trigger = await store.pendingBlocking(userId, courseId);
		return trigger ? { trigger_percentage: trigger.trigger_percentage, done: await store.completedLessonIds(userId, courseId) } : null;
	};

	/** While that feedback is pending, lessons not done yet stay outlines */
	const lockForFeedback = (fb, l) =>
		!fb || !l || l.locked || fb.done.has(l.id) ? l : { ...hideContent(l), locked: true, feedback_required: true };

	/**
	 * A Series' free videos: the lessons behind the first free_count videos of
	 * its published playlist (those out now, in playlist order), the same ones
	 * that play for every signed-in member on the dashboard
	 */
	const freeSeriesLessonIds = async (pool, courseId) => {
		const r = await pool.query(
			`SELECT pv.lesson_id, p.free_count
			 FROM playlists p
			 JOIN courses c ON c.id = p.course_id AND c.is_series AND c.is_published
			 JOIN playlist_videos pv ON pv.playlist_id = p.id
			 WHERE p.course_id = $1 AND p.status = 'published'
			   AND NOT (pv.publish_at IS NOT NULL AND pv.publish_at > NOW())
			 ORDER BY pv.position, pv.id`,
			[courseId]
		);
		const free = r.rows.length ? r.rows[0].free_count : 0;
		return new Set(r.rows.slice(0, free).map((v) => v.lesson_id).filter(Boolean));
	};

	/**
	 * For a signed-in member the Series isn't open to: its free videos play
	 * (marked free, with play links); every other lesson stays an outline
	 */
	const openFreeLessons = async (req, courseId, lessons) => {
		const outline = (l) => (l ? hideContent(lockClosed(null, l)) : l);
		if (!req.user?.id) return lessons.map(outline);
		const freeIds = await freeSeriesLessonIds(req.app.locals.pool, courseId);
		if (!freeIds.size) return lessons.map(outline);
		const free = lessons.filter((l) => l && freeIds.has(l.id) && !lessonClosed(null, l)).map((l) => ({ ...l, free: true }));
		const linked = new Map((await withPlayLinks(req.app.locals.pool, free)).map((l) => [l.id, l]));
		return lessons.map((l) => (l && linked.has(l.id) ? linked.get(l.id) : outline(l)));
	};

	const lessonsForViewer = async (req, courseId, lessons) => {
		const allowed =
			req.user?.is_admin ||
			(req.user?.id && courseId && (await new UserStore(req.app.locals.pool).isUserEnrolled(req.user.id, courseId)));
		if (!allowed) return courseId ? openFreeLessons(req, courseId, lessons || []) : (lessons || []).map((l) => hideContent(lockClosed(null, l)));
		if (req.user?.is_admin) return lessons;
		const gate = await new MembershipStore(req.app.locals.pool).lessonGate(req.user.id, courseId);
		const fb = await pendingFeedback(req.app.locals.pool, req.user.id, courseId);
		const visible = (lessons || []).map((l) => lockForFeedback(fb, lockClosed(gate, l)));
		const linked = await withPlayLinks(req.app.locals.pool, visible.filter((l) => l && !l.locked));
		const byId = new Map(linked.map((l) => [l.id, l]));
		return visible.map((l) => (l && byId.has(l.id) ? byId.get(l.id) : l));
	};

	const index = async (req, res) => {
		try {
			const store = new CourseStore(req.app.locals.pool);
			const courses = await store.index();
			return res.status(200).json(courses);
		} catch (error) {
			console.error('Get courses error:', error);
			return res.status(500).json({ error: 'Failed to retrieve courses' });
		}
	};

	/**
	 * Get single course with full details
	 * GET /courses/:id
	 */
	const show = async (req, res) => {
		try {
			const store = new CourseStore(req.app.locals.pool);
			const courseId = parseInt(req.params.id);
			const course = await store.show(courseId);

			if (!course) {
				return res.status(404).json({ error: 'Course not found' });
			}

			// Lesson videos and text are for admins and students with an active
			// enrollment (a suspended one, or a membership that ended, doesn't
			// count); everyone else (the public course page, the catalog) gets
			// the outline only.
			const canViewContent =
				req.user?.is_admin ||
				(req.user?.id &&
					(await new UserStore(req.app.locals.pool).isUserEnrolled(
						req.user.id,
						courseId
					)));
			if (!canViewContent) {
				// An outline only, except a Series' free videos for signed-in members
				const all = course.modules.flatMap((m) => m.lessons || []);
				const shown = new Map(
					(await openFreeLessons(req, courseId, all)).filter(Boolean).map((l) => [l.id, l])
				);
				course.modules = course.modules.map((module) => ({
					...module,
					lessons: (module.lessons || []).map((lesson) => (lesson ? shown.get(lesson.id) || lesson : lesson)),
				}));
			} else if (!req.user?.is_admin) {
				// Closed lessons stay outlines: scheduled, not released by the
				// monthly Pass yet, or new since they left this Series
				const gate = await new MembershipStore(req.app.locals.pool).lessonGate(req.user.id, courseId);
				// Guided feedback that blocks progress: lessons not done yet wait for it
				const fb = await pendingFeedback(req.app.locals.pool, req.user.id, courseId);
				course.modules = course.modules.map((module) => ({
					...module,
					...(gate.open && !gate.open.has(module.id) && { locked: true }),
					lessons: (module.lessons || []).map((l) => lockForFeedback(fb, lockClosed(gate, l))),
				}));
				if (fb) course.feedback_required = { trigger_percentage: fb.trigger_percentage };
				if (gate.open) course.membership_modules = gate.open.size;
				// Students play lesson videos through expiring links to private copies
				const linked = await withPlayLinks(
					req.app.locals.pool,
					course.modules.flatMap((m) => (m.lessons || []).filter((l) => l && !l.locked))
				);
				const byId = new Map(linked.map((l) => [l.id, l]));
				course.modules = course.modules.map((module) => ({
					...module,
					lessons: (module.lessons || []).map((l) => (l && byId.has(l.id) ? byId.get(l.id) : l)),
				}));
			}

			// Admins keep each lesson's real address (the editor saves it back) and
			// also get a play link: a video moved over from a playlist may exist
			// only as its private copy
			if (req.user?.is_admin) {
				const lessons = course.modules.flatMap((m) => (m.lessons || []).filter(Boolean));
				const linked = await withPlayLinks(req.app.locals.pool, lessons);
				const links = new Map(linked.map((l) => [l.id, l.content_url]));
				course.modules = course.modules.map((module) => ({
					...module,
					lessons: (module.lessons || []).map((l) =>
						l && links.get(l.id) !== l.content_url ? { ...l, play_url: links.get(l.id) } : l
					),
				}));
			}

			// The launch code itself is only for admins; the public page just
			// needs to know there is one
			if (req.user?.is_admin) {
				course.launch_code = await getLaunchCode(req.app.locals.pool, courseId);
			} else {
				course.has_launch_code = await hasLaunchCode(req.app.locals.pool, courseId);
			}

			return res.status(200).json(course);
		} catch (error) {
			console.error('Get course error:', error);
			return res.status(500).json({ error: 'Failed to retrieve course' });
		}
	};

	/**
	 * Create new course
	 * POST /courses
	 */
	const create = async (req, res) => {
		try {
			const split = splitLaunchCode(req.body);
			if (split.error) return res.status(400).json({ error: split.error });
			const { features, ...courseData } = split.body; // Extract features separately

			// Validate course data
			const { error } = validateCourse(courseData);
			if (error) {
				return res.status(400).json({ error: error.details[0].message });
			}

			const store = new CourseStore(req.app.locals.pool);
			const newCourse = await store.create(courseData);

			// Add course features if provided
			if (features !== undefined && features.length > 0) {
				await store.updateCourseFeatures(newCourse.id, features);
			}
			if (split.launchCode !== undefined) {
				await setLaunchCode(req.app.locals.pool, newCourse.id, split.launchCode);
			}

			// Return created course with features
			const fullCourse = await store.show(newCourse.id);
			fullCourse.launch_code = await getLaunchCode(req.app.locals.pool, newCourse.id);
			syncMembers(req.app.locals.pool, newCourse);
			return res.status(201).json(fullCourse);
		} catch (error) {
			console.error('Create course error:', error);
			return res.status(500).json({ error: 'Failed to create course' });
		}
	};

	/**
	 * Update existing course
	 * PUT /courses/:id
	 */
	const update = async (req, res) => {
		try {
			const store = new CourseStore(req.app.locals.pool);

			// Get the current course first to check for image changes
			const currentCourse = await store.show(parseInt(req.params.id));
			if (!currentCourse) {
				return res.status(404).json({ error: 'Course not found' });
			}

			// Validate course data
			const { error } = validateCourse(req.body);
			if (error) {
				return res.status(400).json({ error: error.details[0].message });
			}

			// Update the course
			const updatedCourse = await store.update(
				req.body,
				parseInt(req.params.id)
			);

			// Clean up old Cloudinary image if it changed
			if (
				currentCourse.image_url &&
				req.body.image_url &&
				currentCourse.image_url !== req.body.image_url
			) {
				try {
					const {
						deleteImageDirect,
						extractPublicIdFromUrl,
					} = require('./cloudinary');
					const publicId = extractPublicIdFromUrl(currentCourse.image_url);
					if (publicId) {
						await deleteImageDirect(publicId);
						console.log('Deleted old Cloudinary course image:', publicId);
					}
				} catch (imageError) {
					console.warn(
						'Failed to delete old Cloudinary course image:',
						imageError.message
					);
					// Don't fail the operation if image cleanup fails
				}
			}

			syncMembers(req.app.locals.pool, updatedCourse);
			return res.status(200).json(updatedCourse);
		} catch (error) {
			console.error('Update course error:', error);
			return res.status(500).json({ error: 'Failed to update course' });
		}
	};

	/**
	 * Delete course
	 * DELETE /courses/:id
	 */
	const deleteCourse = async (req, res) => {
		try {
			const store = new CourseStore(req.app.locals.pool);

			// Get the course first to check for images
			const courseToDelete = await store.show(parseInt(req.params.id));
			if (!courseToDelete) {
				return res.status(404).json({ error: 'Course not found' });
			}

			// Delete the course from database (and its lessons' private video copies)
			const copies = await copiesFor(req.app.locals.pool, { courseId: parseInt(req.params.id) });
			const deletedCourse = await store.delete(parseInt(req.params.id));
			destroyQuietly(copies);

			// Clean up Cloudinary images if they exist
			if (courseToDelete.image_url) {
				try {
					const {
						deleteImageDirect,
						extractPublicIdFromUrl,
					} = require('./cloudinary');
					const publicId = extractPublicIdFromUrl(courseToDelete.image_url);
					if (publicId) {
						await deleteImageDirect(publicId);
						console.log('Deleted Cloudinary course image:', publicId);
					}
				} catch (imageError) {
					console.warn(
						'Failed to delete Cloudinary course image:',
						imageError.message
					);
					// Don't fail the operation if image cleanup fails
				}
			}

			return res.status(200).json({
				message: 'Course deleted successfully',
				course: deletedCourse,
			});
		} catch (error) {
			console.error('Delete course error:', error);
			return res.status(500).json({ error: 'Failed to delete course' });
		}
	};

	/**
	 * Submit quiz responses and mark lesson complete
	 * POST /lessons/:lessonId/submit-quiz
	 */
	const submitQuiz = async (req, res) => {
		try {
			const { lessonId } = req.params;
			const { userId, responses, quizScore } = req.body;

			if (!userId || !responses || !Array.isArray(responses)) {
				return res.status(400).json({
					error: 'User ID and responses array are required',
				});
			}

			// Validate response format
			for (const response of responses) {
				if (
					!response.question_id ||
					!response.question_text ||
					response.user_answer === undefined ||
					response.correct_answer === undefined ||
					typeof response.is_correct !== 'boolean'
				) {
					return res.status(400).json({
						error:
							'Invalid response format. Each response must have question_id, question_text, user_answer, correct_answer, and is_correct fields',
					});
				}
			}

			const store = new CourseStore(req.app.locals.pool);

			// Mark lesson complete with quiz responses
			const progress = await store.markLessonComplete(
				parseInt(userId),
				parseInt(lessonId),
				quizScore,
				responses
			);

			// Get the course ID for this lesson to update overall course progress
			const lessonSql = `
			SELECT m.course_id 
			FROM lessons l 
			JOIN modules m ON l.module_id = m.id 
			WHERE l.id = $1
		`;
			const lessonResult = await req.app.locals.pool.query(lessonSql, [parseInt(lessonId)]);
			const courseId = lessonResult.rows[0]?.course_id;

			if (courseId) {
				// Auto-calculate and update course progress
				const { UserStore } = require('../models/user');
				const userStore = new UserStore(req.app.locals.pool);
				await userStore.calculateCourseProgress(parseInt(userId), courseId);
			}

			return res.status(200).json({
				message: 'Quiz submitted successfully',
				progress,
				score: quizScore,
			});
		} catch (error) {
			console.error('Submit quiz error:', error);
			return res.status(500).json({ error: 'Failed to submit quiz' });
		}
	};

	/**
	 * Get user's quiz responses for a lesson
	 * GET /lessons/:lessonId/quiz-responses?userId=123&attempt=1
	 */
	const getQuizResponses = async (req, res) => {
		try {
			const { lessonId } = req.params;
			const { userId, attempt } = req.query;

			if (!userId) {
				return res.status(400).json({ error: 'User ID is required' });
			}

			const store = new CourseStore(req.app.locals.pool);
			const responses = await store.getUserQuizResponses(
				parseInt(userId),
				parseInt(lessonId),
				attempt ? parseInt(attempt) : null
			);

			return res.status(200).json(responses);
		} catch (error) {
			console.error('Get quiz responses error:', error);
			return res.status(500).json({ error: 'Failed to get quiz responses' });
		}
	};

	/**
	 * Get quiz analytics for a lesson (admin only)
	 * GET /lessons/:lessonId/quiz-analytics
	 */
	const getQuizAnalytics = async (req, res) => {
		try {
			const { lessonId } = req.params;

			const store = new CourseStore(req.app.locals.pool);
			const analytics = await store.getQuizAnalytics(parseInt(lessonId));

			return res.status(200).json(analytics);
		} catch (error) {
			console.error('Get quiz analytics error:', error);
			return res.status(500).json({ error: 'Failed to get quiz analytics' });
		}
	};

	/**
	 * Get user's quiz attempt history
	 * GET /lessons/:lessonId/quiz-attempts?userId=123
	 */
	const getQuizAttempts = async (req, res) => {
		try {
			const { lessonId } = req.params;
			const { userId } = req.query;

			if (!userId) {
				return res.status(400).json({ error: 'User ID is required' });
			}

			const store = new CourseStore(req.app.locals.pool);
			const attempts = await store.getUserQuizAttempts(
				parseInt(userId),
				parseInt(lessonId)
			);

			return res.status(200).json(attempts);
		} catch (error) {
			console.error('Get quiz attempts error:', error);
			return res.status(500).json({ error: 'Failed to get quiz attempts' });
		}
	};

	// ========================
	// MODULE HANDLERS
	// ========================

	/**
	 * Create new module for a course
	 * POST /courses/:courseId/modules
	 */
	const createModule = async (req, res) => {
		try {
			const moduleData = {
				...req.body,
				course_id: parseInt(req.params.courseId),
			};

			// Validate module data
			const { error } = validateModule(moduleData);
			if (error) {
				return res.status(400).json({ error: error.details[0].message });
			}

			const store = new CourseStore(req.app.locals.pool);
			const newModule = await store.createModule(moduleData);

			return res.status(201).json(newModule);
		} catch (error) {
			console.error('Create module error:', error);
			return res.status(500).json({ error: 'Failed to create module' });
		}
	};

	/**
	 * Update existing module
	 * PUT /modules/:id
	 */
	const updateModule = async (req, res) => {
		try {
			// Validate module data
			const { error } = validateModule(req.body);
			if (error) {
				return res.status(400).json({ error: error.details[0].message });
			}

			const store = new CourseStore(req.app.locals.pool);
			const updatedModule = await store.updateModule(
				req.body,
				parseInt(req.params.id)
			);

			if (!updatedModule) {
				return res.status(404).json({ error: 'Module not found' });
			}

			return res.status(200).json(updatedModule);
		} catch (error) {
			console.error('Update module error:', error);
			return res.status(500).json({ error: 'Failed to update module' });
		}
	};

	/**
	 * Delete module
	 * DELETE /modules/:id
	 */
	const deleteModule = async (req, res) => {
		try {
			const store = new CourseStore(req.app.locals.pool);
			const copies = await copiesFor(req.app.locals.pool, { moduleId: parseInt(req.params.id) });
			const deletedModule = await store.deleteModule(parseInt(req.params.id));
			if (deletedModule) destroyQuietly(copies);

			if (!deletedModule) {
				return res.status(404).json({ error: 'Module not found' });
			}

			return res.status(200).json({
				message: 'Module deleted successfully',
				module: deletedModule,
			});
		} catch (error) {
			console.error('Delete module error:', error);
			return res.status(500).json({ error: 'Failed to delete module' });
		}
	};

	// ========================
	// LESSON HANDLERS
	// ========================

	/**
	 * Get all lessons for a course
	 * GET /course/:courseId/lessons
	 */
	const getLessonsByCourse = async (req, res) => {
		const { courseId } = req.params;

		try {
			const store = new CourseStore(req.app.locals.pool);
			const lessons = await store.getLessonsByCourse(parseInt(courseId));
			return res.status(200).json(await lessonsForViewer(req, parseInt(courseId), lessons));
		} catch (error) {
			console.error('Get lessons by course error:', error);
			return res.status(500).json({ error: 'Failed to get lessons' });
		}
	};

	/**
	 * Get lessons for a specific module
	 * GET /module/:moduleId/lessons
	 */
	const getLessonsByModule = async (req, res) => {
		const { moduleId } = req.params;

		try {
			const store = new CourseStore(req.app.locals.pool);
			const lessons = await store.getLessonsByModule(parseInt(moduleId));
			const owner = await req.app.locals.pool.query('SELECT course_id FROM modules WHERE id = $1', [parseInt(moduleId)]);
			return res.status(200).json(await lessonsForViewer(req, owner.rows[0]?.course_id, lessons));
		} catch (error) {
			console.error('Get lessons by module error:', error);
			return res.status(500).json({ error: 'Failed to get lessons' });
		}
	};

	/**
	 * Create new lesson for a module
	 * POST /modules/:moduleId/lessons
	 */
	const createLesson = async (req, res) => {
		const { moduleId } = req.params;

		try {
			const store = new CourseStore(req.app.locals.pool);

			// Get the next order sequence automatically
			const nextOrder = await store.getNextLessonOrderSequence(
				parseInt(moduleId)
			);

			const lesson = {
				module_id: parseInt(moduleId),
				title: req.body.title,
				lesson_type: req.body.lesson_type,
				content_url: req.body.content_url,
				content_text: req.body.content_text,
				duration_minutes: req.body.duration_minutes,
				order_sequence: req.body.order_sequence || nextOrder, // Use provided or auto-generate
				is_required: req.body.is_required,
				publish_at: req.body.publish_at || null,
			};

			// Validate lesson data
			const { error } = validateLesson(lesson);
			if (error) {
				return res.status(400).json({ error: error.details[0].message });
			}

			const newLesson = await store.createLesson(lesson);
			prepareLessonVideoLater(req.app.locals.pool, newLesson?.id);
			return res.status(201).json(newLesson);
		} catch (error) {
			console.error('Create lesson error:', error);
			return res.status(500).json({ error: 'Failed to create lesson' });
		}
	};
	/**
	 * Update existing lesson
	 * PUT /lessons/:id
	 */
	const updateLesson = async (req, res) => {
		try {
			const store = new CourseStore(req.app.locals.pool);

			// Get the current lesson first to check for content_url changes
			const sql = 'SELECT * FROM lessons WHERE id = $1';
			const lessonResult = await req.app.locals.pool.query(sql, [parseInt(req.params.id)]);
			const currentLesson = lessonResult.rows[0];

			if (!currentLesson) {
				return res.status(404).json({ error: 'Lesson not found' });
			}

			// Validate lesson data
			const { error } = validateLesson(req.body);
			if (error) {
				return res.status(400).json({ error: error.details[0].message });
			}

			// Update the lesson
			const updatedLesson = await store.updateLesson(
				req.body,
				parseInt(req.params.id)
			);
			prepareLessonVideoLater(req.app.locals.pool, parseInt(req.params.id));
			// A Series Pass article made from this lesson gets its new text
			await syncSharedArticle(req.app.locals.pool, parseInt(req.params.id)).catch((err) =>
				console.error('Shared article sync failed:', err.message)
			);

			// Clean up old Cloudinary content if it changed
			if (
				currentLesson.content_url &&
				req.body.content_url &&
				currentLesson.content_url !== req.body.content_url
			) {
				try {
					const {
						deleteImageDirect,
						extractPublicIdFromUrl,
					} = require('./cloudinary');
					const publicId = extractPublicIdFromUrl(currentLesson.content_url);
					if (publicId) {
						await deleteImageDirect(publicId);
						console.log('Deleted old Cloudinary lesson content:', publicId);
					}
				} catch (imageError) {
					console.warn(
						'Failed to delete old Cloudinary lesson content:',
						imageError.message
					);
					// Don't fail the operation if image cleanup fails
				}
			}

			return res.status(200).json(updatedLesson);
		} catch (error) {
			console.error('Update lesson error:', error);
			return res.status(500).json({ error: 'Failed to update lesson' });
		}
	};

	/**
	 * Delete lesson
	 * DELETE /lessons/:id
	 */
	const deleteLesson = async (req, res) => {
		try {
			const store = new CourseStore(req.app.locals.pool);

			// Get the lesson first to check for content
			const sql = 'SELECT * FROM lessons WHERE id = $1';
			const lessonResult = await req.app.locals.pool.query(sql, [parseInt(req.params.id)]);
			const lessonToDelete = lessonResult.rows[0];

			if (!lessonToDelete) {
				return res.status(404).json({ error: 'Lesson not found' });
			}

			// Delete the lesson from database (and its video's private copy)
			const deletedLesson = await store.deleteLesson(parseInt(req.params.id));
			destroyQuietly([lessonToDelete.private_id]);

			// Clean up Cloudinary content if it exists
			if (lessonToDelete.content_url) {
				try {
					const {
						deleteImageDirect,
						extractPublicIdFromUrl,
					} = require('./cloudinary');
					const publicId = extractPublicIdFromUrl(lessonToDelete.content_url);
					if (publicId) {
						await deleteImageDirect(publicId);
						console.log('Deleted Cloudinary lesson content:', publicId);
					}
				} catch (imageError) {
					console.warn(
						'Failed to delete Cloudinary lesson content:',
						imageError.message
					);
					// Don't fail the operation if image cleanup fails
				}
			}

			return res.status(200).json({
				message: 'Lesson deleted successfully',
				lesson: deletedLesson,
			});
		} catch (error) {
			console.error('Delete lesson error:', error);
			return res.status(500).json({ error: 'Failed to delete lesson' });
		}
	};

	app.put(
		'/courses/:id',
		authenticationToken,
		requireAdmin,
		async (req, res) => {
			try {
				const courseId = parseInt(req.params.id);
				const split = splitLaunchCode(req.body);
				if (split.error) return res.status(400).json({ error: split.error });
				const { features, ...courseData } = split.body; // Extract features separately

				const { error } = validateCourse(courseData);
				if (error) {
					return res.status(400).json({ error: error.details[0].message });
				}

				const store = new CourseStore(req.app.locals.pool);

				// Get the current course first to check for image changes
				const currentCourse = await store.show(courseId);
				if (!currentCourse) {
					return res.status(404).json({ error: 'Course not found' });
				}

				// Update course basic info
				const updatedCourse = await store.update(courseData, courseId);

				// Clean up old Cloudinary image if it changed
				if (
					currentCourse.image_url &&
					courseData.image_url &&
					currentCourse.image_url !== courseData.image_url
				) {
					try {
						const {
							deleteImageDirect,
							extractPublicIdFromUrl,
						} = require('./cloudinary');
						const publicId = extractPublicIdFromUrl(currentCourse.image_url);
						if (publicId) {
							await deleteImageDirect(publicId);
							console.log('Deleted old Cloudinary course image:', publicId);
						}
					} catch (imageError) {
						console.warn(
							'Failed to delete old Cloudinary course image:',
							imageError.message
						);
						// Don't fail the operation if image cleanup fails
					}
				}

				// Update course features if provided
				if (features !== undefined) {
					await store.updateCourseFeatures(courseId, features);
				}
				if (split.launchCode !== undefined) {
					await setLaunchCode(req.app.locals.pool, courseId, split.launchCode);
				}

				// Return updated course with features
				const fullCourse = await store.show(courseId);
				fullCourse.launch_code = await getLaunchCode(req.app.locals.pool, courseId);
				syncMembers(req.app.locals.pool, updatedCourse);
				res.json(fullCourse);
			} catch (error) {
				console.error('Update course error:', error);
				res.status(500).json({ error: 'Failed to update course' });
			}
		}
	);

	// ========================
	// PROGRESS HANDLERS
	// ========================

	/**
	 * Mark lesson as completed
	 * POST /lessons/:lessonId/complete
	 */
	const markLessonComplete = async (req, res) => {
		try {
			const { lessonId } = req.params;
			const { userId, quizScore } = req.body;

			if (!userId) {
				return res.status(400).json({ error: 'User ID is required' });
			}

			const store = new CourseStore(req.app.locals.pool);
			const progress = await store.markLessonComplete(
				parseInt(userId),
				parseInt(lessonId),
				quizScore
			);

			// Get the course ID for this lesson to update overall course progress
			const lessonSql = `
				SELECT m.course_id 
				FROM lessons l 
				JOIN modules m ON l.module_id = m.id 
				WHERE l.id = $1
			`;
			const lessonResult = await req.app.locals.pool.query(lessonSql, [parseInt(lessonId)]);
			const courseId = lessonResult.rows[0]?.course_id;

			if (courseId) {
				// Auto-calculate and update course progress
				const { UserStore } = require('../models/user');
				const userStore = new UserStore(req.app.locals.pool);
				const updatedProgress = await userStore.calculateCourseProgress(
					parseInt(userId),
					courseId
				);
			}

			return res.status(200).json(progress);
		} catch (error) {
			console.error('Mark lesson complete error:', error);
			return res.status(500).json({ error: 'Failed to mark lesson complete' });
		}
	};

	// ========================
	// UTILITY HANDLERS
	// ========================

	/**
	 * Get all course categories
	 * GET /courses/categories
	 */
	const getCategories = async (req, res) => {
		try {
			const store = new CourseStore(req.app.locals.pool);
			const categories = await store.getCategories();
			return res.status(200).json(categories);
		} catch (error) {
			console.error('Get categories error:', error);
			return res.status(500).json({ error: 'Failed to get categories' });
		}
	};

	/**
	 * Search courses
	 * GET /courses/search?q=searchTerm
	 */
	const searchCourses = async (req, res) => {
		try {
			const { q: searchTerm } = req.query;

			if (!searchTerm) {
				return res.status(400).json({ error: 'Search term is required' });
			}

			const store = new CourseStore(req.app.locals.pool);
			const courses = await store.searchCourses(searchTerm);
			return res.status(200).json(courses);
		} catch (error) {
			console.error('Search courses error:', error);
			return res.status(500).json({ error: 'Failed to search courses' });
		}
	};

	/**
	 * Reorder modules in a course
	 * PUT /courses/:courseId/modules/reorder
	 */
	const reorderModules = async (req, res) => {
		const { courseId } = req.params;
		const { moduleOrders } = req.body; // [{moduleId: 1, newOrder: 2}, {moduleId: 2, newOrder: 1}]

		if (!Array.isArray(moduleOrders)) {
			return res.status(400).json({ error: 'moduleOrders must be an array' });
		}

		try {
			const store = new CourseStore(req.app.locals.pool);
			await store.reorderModules(parseInt(courseId), moduleOrders);

			return res.status(200).json({ message: 'Modules reordered successfully' });
		} catch (error) {
			console.error('Reorder modules error:', error);
			return res.status(500).json({ error: 'Failed to reorder modules' });
		}
	};

	/**
	 * Reorder lessons in a module
	 * PUT /modules/:moduleId/lessons/reorder
	 */
	const reorderLessons = async (req, res) => {
		const { moduleId } = req.params;
		const { lessonOrders } = req.body; // [{lessonId: 1, newOrder: 2}, {lessonId: 2, newOrder: 1}]

		try {
			const store = new CourseStore(req.app.locals.pool);
			await store.reorderLessons(parseInt(moduleId), lessonOrders);

			// Optionally normalize after reordering
			const normalizedLessons = await store.normalizeLessonOrder(
				parseInt(moduleId)
			);

			return res.status(200).json({
				message: 'Lessons reordered successfully',
				lessons: normalizedLessons,
			});
		} catch (error) {
			console.error('Reorder lessons error:', error);
			return res.status(500).json({ error: 'Failed to reorder lessons' });
		}
	};

	/**
	 * Move a lesson to another module (same course) at a 0-based position
	 * PUT /lessons/:id/move  { moduleId, position }
	 */
	const moveLesson = async (req, res) => {
		const lessonId = Number(req.params.id);
		const moduleId = Number(req.body?.moduleId);
		const position = Number(req.body?.position);
		if (![lessonId, moduleId, position].every((n) => Number.isInteger(n) && n >= 0)) {
			return res.status(400).json({ error: 'lesson id, moduleId and position are required' });
		}
		try {
			const store = new CourseStore(req.app.locals.pool);
			const moved = await store.moveLesson(lessonId, moduleId, position);
			if (!moved) return res.status(404).json({ error: 'Lesson or module not found' });
			return res.status(200).json({ message: 'Lesson moved', ...moved });
		} catch (error) {
			if (error.status === 400) return res.status(400).json({ error: error.message });
			console.error('Move lesson error:', error);
			return res.status(500).json({ error: 'Failed to move lesson' });
		}
	};

	/**
	 * Normalize lesson order in a module
	 * POST /modules/:moduleId/lessons/normalize
	 */
	const normalizeLessonOrder = async (req, res) => {
		const { moduleId } = req.params;

		try {
			const store = new CourseStore(req.app.locals.pool);
			const lessons = await store.normalizeLessonOrder(parseInt(moduleId));
			return res.status(200).json(lessons);
		} catch (error) {
			console.error('Normalize lesson order error:', error);
			return res
				.status(500)
				.json({ error: 'Failed to normalize lesson order' });
		}
	};

	// Public routes
	app.get('/courses', index);
	app.get('/courses/categories', getCategories);
	app.get('/courses/search', searchCourses);
	app.get('/courses/:id', optionalAuth, show);

	// New lesson query routes (public or protected as needed)
	app.get(
		'/courses/:courseId/lessons',
		authenticationToken,
		getLessonsByCourse
	);
	app.get(
		'/modules/:moduleId/lessons',
		authenticationToken,
		getLessonsByModule
	);

	// Protected routes (admin only)
	app.post('/courses', authenticationToken, requireAdmin, create);
	app.put('/courses/:id', authenticationToken, requireAdmin, update);
	app.delete('/courses/:id', authenticationToken, requireAdmin, deleteCourse);

	// Module routes (admin only)
	app.post(
		'/courses/:courseId/modules',
		authenticationToken,
		requireAdmin,
		createModule
	);
	app.put('/modules/:id', authenticationToken, requireAdmin, updateModule);
	app.delete('/modules/:id', authenticationToken, requireAdmin, deleteModule);

	// Lesson routes (admin only)
	app.post(
		'/modules/:moduleId/lessons',
		authenticationToken,
		requireAdmin,
		createLesson
	);
	app.put('/lessons/:id', authenticationToken, requireAdmin, updateLesson);

	/** PUT /admin/courses/:id/current { current }: mark a Series as the one being taught now (or not) */
	app.put('/admin/courses/:id/current', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const id = parseInt(req.params.id);
			if (!Number.isInteger(id) || typeof req.body?.current !== 'boolean') {
				return res.status(400).json({ error: 'Send current: true or false' });
			}
			const r = await pool.query(
				'UPDATE courses SET is_current = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND is_series RETURNING id, is_current',
				[id, req.body.current]
			);
			if (!r.rowCount) return res.status(404).json({ error: 'Series not found' });
			return res.json(r.rows[0]);
		} catch (err) {
			console.error('Set current Series error:', err.message);
			return res.status(500).json({ error: 'Could not update the Series' });
		}
	});
	app.delete('/lessons/:id', authenticationToken, requireAdmin, deleteLesson);

	/**
	 * Progress and quiz routes: a student acts only as themselves, only in a
	 * course they're enrolled in, and not on a lesson closed to them (see
	 * lockClosed). Admins may act for anyone.
	 */
	const releasedLessonOnly = async (req, res, next) => {
		try {
			if (req.user?.is_admin) return next();
			// The routes read the student from the body or query: it is always the one signed in
			if (req.body && typeof req.body === 'object') req.body.userId = req.user.id;
			// (req.query is re-read on every access in Express 5, so pin a copy)
			Object.defineProperty(req, 'query', { value: { ...req.query, userId: String(req.user.id) }, configurable: true });
			const lesson = (
				await pool.query(
					'SELECT l.module_id, l.publish_at, l.created_at, m.course_id FROM lessons l JOIN modules m ON m.id = l.module_id WHERE l.id = $1',
					[parseInt(req.params.lessonId)]
				)
			).rows[0];
			if (!lesson) return next();
			if (!(await new UserStore(pool).isUserEnrolled(req.user.id, lesson.course_id))) {
				return res.status(403).json({ error: 'Enroll in this course to save your progress.' });
			}
			const why = lessonClosed(await new MembershipStore(pool).lessonGate(req.user.id, lesson.course_id), lesson);
			if (why === 'scheduled') return res.status(403).json({ error: 'This lesson opens later.' });
			if (why === 'module') return res.status(403).json({ error: 'This lesson opens later with your Series Pass.' });
			if (why === 'switched') return res.status(403).json({ error: 'This lesson came out after you switched Series. Pick this Series again to open it.' });
			req.lessonCourseId = lesson.course_id;
			return next();
		} catch (err) {
			return next(err);
		}
	};

	/**
	 * Completing a lesson or submitting a quiz: refused while guided feedback
	 * that blocks progress is pending, for lessons not done yet (after
	 * releasedLessonOnly, which finds the lesson's course)
	 */
	const feedbackGate = async (req, res, next) => {
		try {
			if (req.user?.is_admin || !req.lessonCourseId) return next();
			const fb = await pendingFeedback(pool, req.user.id, req.lessonCourseId);
			if (fb && !fb.done.has(parseInt(req.params.lessonId))) {
				return res.status(403).json({
					error: 'Please share your course feedback to continue.',
					feedback_required: { trigger_percentage: fb.trigger_percentage },
				});
			}
			return next();
		} catch (err) {
			return next(err);
		}
	};

	/** A fresh play link for a lesson's video, when the one the player has runs out (same checks as progress) */
	app.get('/lessons/:lessonId/play-url', authenticationToken, releasedLessonOnly, feedbackGate, async (req, res) => {
		try {
			const row = (
				await pool.query(
					`SELECT private_id, private_format, private_duration FROM lessons
					 WHERE id = $1 AND private_id IS NOT NULL AND private_source = content_url`,
					[parseInt(req.params.lessonId)]
				)
			).rows[0];
			if (!row) return res.status(404).json({ error: 'No private video for this lesson' });
			return res.status(200).json({ play_url: playUrl(row.private_id, row.private_format, linkHours(row.private_duration)) });
		} catch (err) {
			console.error('Lesson play link error:', err.message);
			return res.status(500).json({ error: 'Could not load the video' });
		}
	});

	// Progress routes
	app.post(
		'/lessons/:lessonId/complete',
		authenticationToken,
		releasedLessonOnly,
		feedbackGate,
		markLessonComplete
	);
	app.put(
		'/courses/:courseId/modules/reorder',
		authenticationToken,
		requireAdmin,
		reorderModules
	);
	// reorder and normalize lesson order
	app.put(
		'/modules/:moduleId/lessons/reorder',
		authenticationToken,
		requireAdmin,
		reorderLessons
	);
	app.put('/lessons/:id/move', authenticationToken, requireAdmin, moveLesson);
	app.post(
		'/modules/:moduleId/lessons/normalize',
		authenticationToken,
		requireAdmin,
		normalizeLessonOrder
	);

	app.post('/lessons/:lessonId/submit-quiz', authenticationToken, releasedLessonOnly, feedbackGate, submitQuiz);
	app.get(
		'/lessons/:lessonId/quiz-responses',
		authenticationToken,
		releasedLessonOnly,
		getQuizResponses
	);
	app.get(
		'/lessons/:lessonId/quiz-attempts',
		authenticationToken,
		releasedLessonOnly,
		getQuizAttempts
	);

	// Admin quiz analytics
	app.get(
		'/lessons/:lessonId/quiz-analytics',
		authenticationToken,
		requireAdmin,
		getQuizAnalytics
	);
};

module.exports = courses_route;
module.exports.publishDueCourses = publishDueCourses;
