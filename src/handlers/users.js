require('dotenv').config();
const { handleInviteSignup } = require('./playlists');
const { UserStore, handleUserErrors, LEARNING_INTERESTS } = require('../models/user');
const { CourseStore } = require('../models/course');
const { MembershipStore } = require('../models/membership');
const { cancelMembershipsForDeletedAccount, cancelMembershipForDeactivatedAccount } = require('./membership');
const { generateToken } = require('../middleware/auth');
const { rateLimit } = require('../utilis/rateLimit');
const { TermsOfServiceStore } = require('../models/termsOfService');

/**
 * Delete a member's old profile photo from Cloudinary, but only a real
 * uploaded avatar: on our Cloudinary account, in the avatars/ folder, and not
 * used by anyone else. Members can set their photo to any address, so without
 * these checks changing it could delete a site image or someone else's photo.
 */
const removeOwnAvatar = async (pool, avatarUrl, userId) => {
	const { deleteImageDirect, extractPublicIdFromUrl } = require('./cloudinary');
	const cloud = process.env.CLOUDINARY_CLOUD_NAME;
	let url;
	try {
		url = new URL(String(avatarUrl));
	} catch {
		return;
	}
	if (url.hostname !== 'res.cloudinary.com' || !cloud || url.pathname.split('/')[1] !== cloud) return;
	if (!/^\/[^/]+\/image\/upload\//.test(url.pathname)) return;
	const publicId = extractPublicIdFromUrl(url.origin + url.pathname);
	if (!publicId || !/^avatars\/[^/]+$/.test(publicId)) return;
	const shared = await pool.query('SELECT 1 FROM users WHERE avatar = $1 AND id <> $2 LIMIT 1', [avatarUrl, userId]);
	if (shared.rows.length) return;
	await deleteImageDirect(publicId);
};
const { auditInfo } = require('./termsOfService');
const { sendPlatformWelcome } = require('../utilis/platformWelcome');
const { profileError, nameError, artError, yearsError } = require('../utilis/publicName');
const { CURRENT_TERMS_VERSION } = require('../utilis/termsVersion');

// Never send password hashes to the client
const withoutPassword = ({ password, ...user }) => user;

// Members only see their own email; admins see everyone's
const forViewer = (user, viewer) => {
	const visible = withoutPassword(user);
	// The publication flag is for admins only
	if (!viewer?.is_admin) delete visible.name_flagged;
	if (!viewer?.is_admin && String(viewer?.id) !== String(visible.id)) {
		delete visible.feedback_consent;
		delete visible.feedback_consent_at;
		delete visible.terms_version;
		delete visible.email;
		delete visible.newsletter_unsubscribed_at;
		// "What would you like to learn?" is for the admin only
		delete visible.learning_interest;
		delete visible.learning_interest_at;
		// When someone was last on the site is for the admin only (no "online" signal to members)
		delete visible.last_seen_at;
		delete visible.last_login;
	}
	return visible;
};

/**
 * User route handler - manages all user-related endpoints
 */
const users_route = (app) => {
	const pool = app.locals.pool;
	const store = new UserStore(pool);
	const termsStore = new TermsOfServiceStore(pool);

	/**
	 * Get all users (admin endpoint)
	 * POST /verify/users - requires authentication
	 */
	const index = async (req, res) => {
		try {
			const users = await store.index();
			const list = users.map((user) => forViewer(user, req.user));
			if (req.user?.is_admin) {
				// Admins see which playlists each person has unlocked (by inviting a friend, or as that friend)
				const unlocks = (
					await pool.query(
						// with who it came through: the friend they invited, or
						// the person who invited them (unlocks happen in pairs)
						`SELECT u.user_id, p.id, p.title, u.unlocked_at,
						        (SELECT json_build_object('id', iu.id, 'name', COALESCE(NULLIF(iu.name, ''), iu.username))
						         FROM playlist_invite_signups s
						         JOIN playlist_invites i ON i.id = s.invite_id
						         JOIN users iu ON iu.id = i.inviter_id
						         WHERE s.invitee_id = u.user_id AND i.playlist_id = u.playlist_id
						           AND s.accepted_at IS NOT NULL
						         LIMIT 1) AS invited_by,
						        COALESCE((SELECT json_agg(json_build_object('id', fu.id, 'name', COALESCE(NULLIF(fu.name, ''), fu.username))
						                                  ORDER BY s.accepted_at)
						         FROM playlist_invites i
						         JOIN playlist_invite_signups s ON s.invite_id = i.id AND s.accepted_at IS NOT NULL
						         JOIN users fu ON fu.id = s.invitee_id
						         WHERE i.inviter_id = u.user_id AND i.playlist_id = u.playlist_id), '[]') AS invited
						 FROM playlist_unlocks u JOIN playlists p ON p.id = u.playlist_id
						 ORDER BY u.unlocked_at`
					)
				).rows;
				// ...and who has a Series Pass now, with its state for the pill
				const passes = new Map(
					(await new MembershipStore(pool).members())
						.filter((m) => m.has_access)
						.map((m) => [
							m.user_id,
							{
								state:
									m.status === 'granted'
										? 'given'
										: m.status === 'past_due'
										? 'payment_failing'
										: m.cancel_at_period_end || m.status === 'cancelled'
											? 'ending'
											: 'active',
								until: m.current_period_end,
								provider: m.provider,
								price_cents: m.price_cents,
								plan: m.plan === 'yearly' ? 'yearly' : 'monthly',
							},
						])
				);
				for (const user of list) {
					user.series_pass = passes.get(user.id) || null;
					user.unlocked_playlists = unlocks
						.filter((r) => r.user_id === user.id)
						.map(({ id, title, unlocked_at, invited_by, invited }) => ({
							id,
							title,
							unlocked_at,
							invited_by,
							invited,
						}));
				}
			}
			return res.status(200).json(list);
		} catch (error) {
			return res.status(400).json({ error: error.message });
		}
	};

	/**
	 * Get single user by ID
	 * POST /verify/user/:id - requires authentication
	 */
	const show = async (req, res) => {
		try {
			const user = await store.show(parseInt(req.params.id));
			if (!user) {
				return res.status(404).json({ error: 'User not found' });
			}
			return res.status(200).json(forViewer(user, req.user));
		} catch (error) {
			return res.status(400).json({ error: error.message });
		}
	};

	/**
	 * Create new user (registration)
	 * POST /create/user - public endpoint
	 */
	const create = async (req, res) => {
		// First and last name, art and years: required, checked and never altered
		// (feedback may be published as "First L., Art, N years")
		const first_name = typeof req.body.first_name === 'string' ? req.body.first_name.trim() : '';
		const last_name = typeof req.body.last_name === 'string' ? req.body.last_name.trim() : '';
		const art = typeof req.body.martial_art === 'string' ? req.body.martial_art.trim() : '';
		const profileProblem = profileError({ first_name, last_name, art, years: req.body.experience });
		if (profileProblem) return res.status(400).json({ error: profileProblem });
		if (req.body.feedback_consent !== true) {
			return res.status(400).json({ error: 'Please agree that your feedback may be published, to create an account.' });
		}

		// Map request body to our new schema structure
		const user = {
			first_name,
			last_name,
			feedback_consent: true,
			terms_version: CURRENT_TERMS_VERSION(),
			name: `${first_name} ${last_name}`,
			email: req.body.email,
			avatar: req.body.avatar || '',
			username: req.body.username,
			password: req.body.password,
			// Never from the request: anyone can sign up
			is_admin: false,
			city: req.body.city,
			country: req.body.country,
			martial_art: art,
			experience: Number(req.body.experience),
			learning_interest: req.body.learning_interest || null,
			current_courses: req.body.current_courses || [],
			privacy: {
				profile: req.body.privacy?.profile || 'public',
				progress: req.body.privacy?.progress || 'public',
				courses: req.body.privacy?.courses || 'public',
			},
		};

		try {
			// Validate user data
			const { error } = handleUserErrors(user);
			if (error) {
				return res.status(400).json({ error: error.details[0].message });
			}

			// Accounts can't be created without agreeing to the Terms of Service
			if (req.body.terms_accepted !== true) {
				return res
					.status(400)
					.json({ error: 'You must accept the Terms of Service' });
			}

			// Check if email already exists
			const emailExists = await store.emailExists(user.email);
			if (emailExists) {
				return res.status(400).json({ error: 'Email already exists!' });
			}

			// Check if username already exists
			const usernameExists = await store.usernameExists(user.username);
			if (usernameExists) {
				return res.status(400).json({ error: 'Username already exists!' });
			}

			// Create new user
			const newUser = await store.create(user);

			// Record their acceptance; if that fails, don't leave an account without one
			const { cleanIpAddress, userAgent } = auditInfo(req);
			try {
				await termsStore.acceptTerms(
					newUser.id,
					CURRENT_TERMS_VERSION(),
					cleanIpAddress,
					userAgent
				);
			} catch (termsError) {
				await store.delete(newUser.id);
				throw termsError;
			}

			// Signed up through a friend's playlist invite: remember it and send
			// the confirmation email (confirming unlocks the playlist for both)
			if (req.body.invite_code) {
				await handleInviteSignup(req.app.locals.pool, newUser, String(req.body.invite_code));
			}

			// Welcome email (with any launch code that's on for platform sign-ups).
			// In the background: an email problem must never fail a sign-up.
			setImmediate(() => sendPlatformWelcome(req.app.locals.pool, newUser));

			// Generate JWT token
			const token = generateToken(newUser);

			return res.status(201).json({
				token,
				user: {
					id: newUser.id,
					name: newUser.name,
					email: newUser.email,
					username: newUser.username,
					is_admin: newUser.is_admin,
				},
			});
		} catch (error) {
			console.error('User creation error:', error);
			return res.status(500).json({ error: 'Failed to create user' });
		}
	};

	/**
	 * Update existing user
	 * PUT /user/:id - requires user ID authentication
	 */
	const update = async (req, res) => {
		const userId = parseInt(req.params.id);

		try {
			// Get the current user first to check for avatar changes
			const currentUser = await store.show(userId);
			if (!currentUser) {
				return res.status(404).json({ error: 'User not found' });
			}

			// Map request body to our new schema structure
			const user = {
				name: req.body.name,
				email: req.body.email,
				avatar: req.body.avatar,
				username: req.body.username,
				password: req.body.password,
				// Only an admin can change who is an admin; otherwise it stays as it is
				// (a member saving their profile never sends it, and must not be able to)
				is_admin:
					req.user?.is_admin && typeof req.body.is_admin === 'boolean' ? req.body.is_admin : currentUser.is_admin === true,
				city: req.body.city,
				country: req.body.country,
				martial_art: req.body.martial_art,
				experience: req.body.experience,
				current_courses: req.body.current_courses,
				privacy: req.body.privacy,
			};

			// First and last name (published feedback shows "First L."): checked,
			// never altered, and the full name follows them
			if (req.body.first_name !== undefined || req.body.last_name !== undefined) {
				const first = typeof req.body.first_name === 'string' ? req.body.first_name.trim() : '';
				const last = typeof req.body.last_name === 'string' ? req.body.last_name.trim() : '';
				const problem = nameError(first, 'first name') || nameError(last, 'last name');
				if (problem) return res.status(400).json({ error: problem });
				user.first_name = first;
				user.last_name = last;
				user.name = `${first} ${last}`;
			}
			// A member who agreed to publication keeps a valid art and years
			if (currentUser.feedback_consent && !currentUser.is_admin) {
				const problem =
					(user.martial_art !== undefined && artError(user.martial_art)) ||
					(user.experience !== undefined && yearsError(user.experience));
				if (problem) return res.status(400).json({ error: problem });
				if (typeof user.martial_art === 'string') user.martial_art = user.martial_art.trim();
			}

			// Validate user data
			const { error } = handleUserErrors(user);
			if (error) {
				return res.status(400).json({ error: error.details[0].message });
			}

			// Update user
			const updatedUser = await store.update(user, userId);

			// Clean up old Cloudinary avatar if it changed
			if (currentUser.avatar && user.avatar && currentUser.avatar !== user.avatar) {
				try {
					await removeOwnAvatar(req.app.locals.pool, currentUser.avatar, currentUser.id);
				} catch (imageError) {
					console.warn('Failed to delete old Cloudinary avatar:', imageError.message);
					// Don't fail the operation if image cleanup fails
				}
			}

			// Generate new token with updated info
			const token = generateToken(updatedUser);

			return res.status(200).json({
				token,
				user: {
					id: updatedUser.id,
					name: updatedUser.name,
					email: updatedUser.email,
					username: updatedUser.username,
					is_admin: updatedUser.is_admin,
				},
			});
		} catch (error) {
			console.error('User update error:', error);
			return res.status(500).json({ error: 'Failed to update user' });
		}
	};

	/**
	 * Delete user
	 * DELETE /user/:id - requires user ID authentication
	 */
	const deleteUser = async (req, res) => {
		try {
			// Get the user first to check for avatar
			const userToDelete = await store.show(parseInt(req.params.id));
			if (!userToDelete) {
				return res.status(404).json({ error: 'User not found' });
			}

			// Delete the user from database
			// Stop any Series membership billing first
			await cancelMembershipsForDeletedAccount(pool, parseInt(req.params.id));
			const deletedUser = await store.delete(parseInt(req.params.id));

			// Clean up Cloudinary avatar if it exists
			if (userToDelete.avatar) {
				try {
					await removeOwnAvatar(req.app.locals.pool, userToDelete.avatar, userToDelete.id);
				} catch (imageError) {
					console.warn('Failed to delete Cloudinary avatar:', imageError.message);
					// Don't fail the operation if image cleanup fails
				}
			}

			return res.status(200).json({
				message: 'User deleted successfully',
				user: withoutPassword(deletedUser),
			});
		} catch (error) {
			console.error('User deletion error:', error);
			return res.status(500).json({ error: 'Failed to delete user' });
		}
	};

	/**
	 * Authenticate user (login)
	 * POST /user/authenticate - public endpoint
	 */
	const authenticate = async (req, res) => {
		const { username, password } = req.body;
		if (!username || !password) {
			return res
				.status(400)
				.json({ error: 'Username and password are required' });
		}

		try {
			const authUser = await store.authenticate(username, password);
			if (!authUser) {
				return res.status(401).json({ error: 'Invalid username or password' });
			}

			// Generate JWT token
			const token = generateToken(authUser);

			return res.status(200).json({
				token,
				user: {
					id: authUser.id,
					name: authUser.name,
					email: authUser.email,
					username: authUser.username,
					is_admin: authUser.is_admin,
				},
			});
		} catch (error) {
			console.error('Authentication error:', error);
			return res.status(500).json({ error: 'Authentication failed' });
		}
	};

	/**
	 * Get user with privacy settings
	 * GET /user/:id/profile - requires authentication
	 */
	const getUserProfile = async (req, res) => {
		try {
			const userId = parseInt(req.params.id);
			const user = await store.getUserWithPrivacy(userId);
			if (!user) {
				return res.status(404).json({ error: 'User not found' });
			}

			// Get user's enrolled courses
			const userCourses = await store.getUserCourses(userId);
			
			// Extract course IDs from enrollment objects for frontend compatibility
			const courseIds = userCourses ? userCourses.map(enrollment => enrollment.course_id) : [];

			// Add enrolled courses to user object
			const userWithCourses = {
				...forViewer(user, req.user),
				current_courses: courseIds
			};

			return res.status(200).json(userWithCourses);
		} catch (error) {
			console.error('Get user profile error:', error);
			return res.status(500).json({ error: 'Failed to get user profile' });
		}
	};

	/**
	 * Get user's enrolled courses
	 * GET /user/:id/courses - requires authentication
	 */
	const getUserCourses = async (req, res) => {
		try {
			const courses = await store.getUserCourses(parseInt(req.params.id));
			return res.status(200).json(courses);
		} catch (error) {
			console.error('Get user courses error:', error);
			return res.status(500).json({ error: 'Failed to get user courses' });
		}
	};

	/**
	 * Update course progress
	 * PUT /user/:id/course/:courseId/progress - requires authentication
	 */
	const updateCourseProgress = async (req, res) => {
		const { id: userId, courseId } = req.params;
		const { progress } = req.body;

		if (progress < 0 || progress > 100) {
			return res
				.status(400)
				.json({ error: 'Progress must be between 0 and 100' });
		}

		try {
			const updatedProgress = await store.updateCourseProgress(
				parseInt(userId),
				parseInt(courseId),
				progress
			);

			if (!updatedProgress) {
				return res.status(404).json({ error: 'Course enrollment not found' });
			}

			return res.status(200).json(updatedProgress);
		} catch (error) {
			console.error('Update course progress error:', error);
			return res
				.status(500)
				.json({ error: 'Failed to update course progress' });
		}
	};

	/**
	 * Get enrollment counts by course (admin endpoint)
	 * GET /courses/enrollment-counts - requires admin authentication
	 */
	const getCourseEnrollmentCounts = async (req, res) => {
		try {
			const counts = await store.getCourseEnrollmentCounts();
			return res.status(200).json(counts);
		} catch (error) {
			console.error('Get course enrollment counts error:', error);
			return res.status(500).json({ error: 'Failed to get enrollment counts' });
		}
	};

	/**
	 * Get all enrollments (admin endpoint)
	 * GET /enrollments - requires admin authentication
	 */
	const getAllEnrollments = async (req, res) => {
		try {
			const enrollments = await store.getAllEnrollments();
			// Members' pages use this for who's in which course; emails and sign-in times are for the admin only
			if (!req.user?.is_admin) {
				return res
					.status(200)
					.json(enrollments.map(({ email, last_login, amount_paid, ...e }) => e));
			}
			return res.status(200).json(enrollments);
		} catch (error) {
			console.error('Get all enrollments error:', error);
			return res.status(500).json({ error: 'Failed to get all enrollments' });
		}
	};

	/**
	 * Get specific enrollment details
	 * GET /user/:id/enrollment/:courseId - requires authentication
	 */
	const getEnrollment = async (req, res) => {
		const { id: userId, courseId } = req.params;

		try {
			const enrollment = await store.getEnrollment(
				parseInt(userId),
				parseInt(courseId)
			);

			if (!enrollment) {
				return res.status(404).json({ error: 'Enrollment not found' });
			}

			return res.status(200).json(enrollment);
		} catch (error) {
			console.error('Get enrollment error:', error);
			return res
				.status(500)
				.json({ error: 'Failed to get enrollment details' });
		}
	};

	/**
	 * Check if user is enrolled in a course
	 * GET /user/:id/enrolled/:courseId - requires authentication
	 */
	const checkEnrollment = async (req, res) => {
		const { id: userId, courseId } = req.params;

		try {
			const isEnrolled = await store.isUserEnrolled(
				parseInt(userId),
				parseInt(courseId)
			);

			return res.status(200).json({
				enrolled: isEnrolled,
				userId: parseInt(userId),
				courseId: parseInt(courseId),
			});
		} catch (error) {
			console.error('Check enrollment error:', error);
			return res
				.status(500)
				.json({ error: 'Failed to check enrollment status' });
		}
	};

	const enrollInCourse = async (req, res) => {
		const { id: userId, courseId } = req.params;
		const { startDate } = req.body || {};

		try {
			// Self-enrollment is for free, published courses only. Paid courses
			// enroll through payment confirmation; admins use the admin route
			// (or this one) to enroll anyone.
			if (!req.user?.is_admin) {
				const offered = await req.app.locals.pool.query(
					'SELECT is_published, regular_price, is_series FROM courses WHERE id = $1',
					[parseInt(courseId)]
				);
				const course = offered.rows[0];
				if (!course || !course.is_published) {
					return res.status(404).json({ error: 'Course not found' });
				}
				if (course.is_series) {
					return res.status(402).json({ error: 'A Series opens with the Series Pass' });
				}
				if (Number(course.regular_price) > 0) {
					return res
						.status(402)
						.json({ error: 'This course must be purchased to enroll' });
				}
			}

			// Check if already enrolled
			const isAlreadyEnrolled = await store.isUserEnrolled(
				parseInt(userId),
				parseInt(courseId)
			);

			if (isAlreadyEnrolled) {
				return res
					.status(400)
					.json({ error: 'User is already enrolled in this course' });
			}

			const enrollment = await store.enrollUserInCourse(
				parseInt(userId),
				parseInt(courseId),
				startDate || new Date()
			);

			return res.status(201).json({
				message: 'Successfully enrolled in course',
				enrollment,
			});
		} catch (error) {
			console.error('Enrollment error:', error);
			return res.status(500).json({ error: 'Failed to enroll in course' });
		}
	};

	const unenrollFromCourse = async (req, res) => {
		const { id: userId, courseId } = req.params;

		try {
			// Check if user is enrolled (check any enrollment, including suspended)
			const isEnrolled = await store.isUserEnrolledAny(
				parseInt(userId),
				parseInt(courseId)
			);

			if (!isEnrolled) {
				return res
					.status(400)
					.json({ error: 'User is not enrolled in this course' });
			}

			// For user-level unenroll, suspend access (preserve data)
			const result = await store.suspendUserFromCourse(
				parseInt(userId),
				parseInt(courseId)
			);

			return res.status(200).json({
				message: 'Successfully suspended access to course',
				result,
			});
		} catch (error) {
			console.error('Course suspension error:', error);
			return res.status(500).json({ error: 'Failed to suspend course access' });
		}
	};

	/**
	 * Get user's lesson completion status for a course
	 * GET /user/:id/course/:courseId/lessons/progress
	 */
	const getUserLessonProgress = async (req, res) => {
		const { id: userId, courseId } = req.params;

		// Check if user is accessing their own data or if they're an admin
		if (req.user.id !== parseInt(userId) && !req.user.is_admin) {
			return res.status(403).json({ error: 'Access denied' });
		}

		try {
			const courseStore = new CourseStore(req.app.locals.pool);
			const completedLessons = await courseStore.getUserLessonProgress(
				parseInt(userId),
				parseInt(courseId)
			);
			
			return res.status(200).json(completedLessons);
		} catch (error) {
			console.error('Get user lesson progress error:', error);
			return res.status(500).json({ error: 'Failed to get lesson progress' });
		}
	};

	/**
	 * Calculate and update course progress based on completed lessons
	 * POST /user/:id/course/:courseId/calculate-progress
	 */
	const calculateCourseProgress = async (req, res) => {
		const { id: userId, courseId } = req.params;

		try {
			const result = await store.calculateCourseProgress(
				parseInt(userId),
				parseInt(courseId)
			);

			// Handle both old format (number) and new format (object with feedback info)
			if (typeof result === 'object' && result.feedbackTrigger) {
				return res.status(200).json({
					progress: result.progress,
					message: 'Progress calculated and updated',
					feedbackTrigger: result.feedbackTrigger
				});
			} else {
				const progress = typeof result === 'object' ? result.progress : result;
				return res.status(200).json({
					progress,
					message: 'Progress calculated and updated',
				});
			}
		} catch (error) {
			console.error('Calculate course progress error:', error);
			return res.status(500).json({ error: 'Failed to calculate progress' });
		}
	};

	/**
	 * Deactivate user account
	 * POST /user/:id/deactivate - requires user ID authentication
	 */
	const deactivateAccount = async (req, res) => {
		const userId = parseInt(req.params.id);

		try {
			const updatedUser = await store.updateUserStatus(userId, false);
			
			if (!updatedUser) {
				return res.status(404).json({ error: 'User not found' });
			}

			// A deactivated member can't sign in to cancel: stop the Series Pass
			// renewing, and the newsletter
			const passStopped = await cancelMembershipForDeactivatedAccount(pool, userId);
			await pool.query(
				'UPDATE users SET newsletter_unsubscribed_at = COALESCE(newsletter_unsubscribed_at, CURRENT_TIMESTAMP) WHERE id = $1',
				[userId]
			);
			await pool.query(
				'UPDATE newsletter_subscribers SET unsubscribed_at = CURRENT_TIMESTAMP WHERE LOWER(email) = LOWER($1) AND unsubscribed_at IS NULL',
				[updatedUser.email]
			);

			return res.status(200).json({
				message: 'Account deactivated successfully',
				series_pass_stopped: passStopped,
				user: {
					id: updatedUser.id,
					name: updatedUser.name,
					email: updatedUser.email,
					is_active: updatedUser.is_active,
				},
			});
		} catch (error) {
			console.error('Deactivate account error:', error);
			return res.status(500).json({ error: 'Failed to deactivate account' });
		}
	};

	/**
	 * Reactivate user account (admin only)
	 * POST /admin/user/:id/reactivate - requires admin authentication
	 */
	const reactivateAccount = async (req, res) => {
		const userId = parseInt(req.params.id);

		try {
			const updatedUser = await store.updateUserStatus(userId, true);
			
			if (!updatedUser) {
				return res.status(404).json({ error: 'User not found' });
			}

			return res.status(200).json({
				message: 'Account reactivated successfully',
				user: {
					id: updatedUser.id,
					name: updatedUser.name,
					email: updatedUser.email,
					is_active: updatedUser.is_active,
				},
			});
		} catch (error) {
			console.error('Reactivate account error:', error);
			return res.status(500).json({ error: 'Failed to reactivate account' });
		}
	};

	/**
	 * Admin enroll user in course (direct enrollment, bypasses payment)
	 * POST /admin/user/:id/enroll/:courseId - requires admin authentication
	 */
	const adminEnrollUser = async (req, res) => {
		const { id: userId, courseId } = req.params;

		try {
			// Check if user already enrolled (including suspended enrollments,
			// but not a paused one from a Series membership that ended)
			const isAlreadyEnrolled = await store.hasOwnEnrollment(
				parseInt(userId),
				parseInt(courseId)
			);

			if (isAlreadyEnrolled) {
				return res
					.status(400)
					.json({ error: 'User is already enrolled in this course' });
			}

			// Get course and user info for messaging
			const { CourseStore } = require('../models/course');
			const courseStore = new CourseStore(req.app.locals.pool);
			const course = await courseStore.show(parseInt(courseId));
			const user = await store.show(parseInt(userId));

			if (!course || !user) {
				return res.status(404).json({ error: 'Course or user not found' });
			}

			// Direct enrollment (bypasses payment)
			const enrollment = await store.enrollUserInCourse(
				parseInt(userId),
				parseInt(courseId),
				new Date()
			);

			// Send in-app message to user
			try {
				const { MessageStore } = require('../models/message');
				const messageStore = new MessageStore(req.app.locals.pool);
				
				await messageStore.sendMessage(
					req.user.id, // Admin who enrolled them
					parseInt(userId),
					`Great news! An administrator has enrolled you in the course "${course.title}". You now have full access to all course materials and can start learning immediately. Welcome to the course!`,
					null,
					null,
					'automated'
				);
			} catch (messageError) {
				console.warn('Failed to send enrollment notification:', messageError.message);
				// Don't fail the enrollment if messaging fails
			}

			return res.status(201).json({
				message: 'Successfully enrolled user in course',
				enrollment,
				course_title: course.title,
				user_name: user.name
			});
		} catch (error) {
			console.error('Admin enrollment error:', error);
			return res.status(500).json({ error: 'Failed to enroll user in course' });
		}
	};

	/**
	 * Admin suspend user from course (preserve data)
	 * POST /admin/user/:id/enroll/:courseId/suspend - requires admin authentication
	 */
	const adminSuspendFromCourse = async (req, res) => {
		const { id: userId, courseId } = req.params;

		try {
			// Check if user is enrolled (check any enrollment, including suspended)
			const isEnrolled = await store.isUserEnrolledAny(
				parseInt(userId),
				parseInt(courseId)
			);

			if (!isEnrolled) {
				return res
					.status(400)
					.json({ error: 'User is not enrolled in this course' });
			}

			const result = await store.suspendUserFromCourse(
				parseInt(userId),
				parseInt(courseId)
			);

			return res.status(200).json({
				message: 'Successfully suspended user from course',
				result,
			});
		} catch (error) {
			console.error('Admin suspension error:', error);
			return res.status(500).json({ error: 'Failed to suspend user from course' });
		}
	};

	/**
	 * Admin unenroll user from course (delete all data)
	 * DELETE /admin/user/:id/enroll/:courseId - requires admin authentication
	 */
	const adminUnenrollFromCourse = async (req, res) => {
		const { id: userId, courseId } = req.params;

		try {
			// Check if user is enrolled (check any enrollment, including suspended)
			const isEnrolled = await store.isUserEnrolledAny(
				parseInt(userId),
				parseInt(courseId)
			);

			if (!isEnrolled) {
				return res
					.status(400)
					.json({ error: 'User is not enrolled in this course' });
			}

			// Complete removal - deletes all course data
			const result = await store.unenrollUserFromCourse(
				parseInt(userId),
				parseInt(courseId)
			);

			return res.status(200).json({
				message: 'Successfully removed user from course',
				result,
			});
		} catch (error) {
			console.error('Admin unenrollment error:', error);
			return res.status(500).json({ error: 'Failed to remove user from course' });
		}
	};

	/**
	 * Toggle enrollment status (admin only)
	 * POST /admin/user/:id/enroll/:courseId/status - requires admin authentication
	 */
	const toggleEnrollmentStatus = async (req, res) => {
		const { id: userId, courseId } = req.params;
		const { is_active } = req.body;

		if (typeof is_active !== 'boolean') {
			return res.status(400).json({ error: 'is_active must be a boolean value' });
		}

		try {
			// Check if user is enrolled
			const enrollment = await store.getEnrollment(
				parseInt(userId),
				parseInt(courseId)
			);

			if (!enrollment) {
				return res.status(404).json({ error: 'Enrollment not found' });
			}

			const updatedEnrollment = await store.updateEnrollmentStatus(
				parseInt(userId),
				parseInt(courseId),
				is_active
			);

			return res.status(200).json({
				message: `Enrollment ${is_active ? 'activated' : 'suspended'} successfully`,
				enrollment: updatedEnrollment,
			});
		} catch (error) {
			console.error('Toggle enrollment status error:', error);
			return res.status(500).json({ error: 'Failed to update enrollment status' });
		}
	};

	/**
	 * Calculate course progress with integrated feedback trigger checking
	 * PUT /user/:id/course/:courseId/calculate-progress
	 */
	const calculateCourseProgressWithFeedback = async (req, res) => {
		const { id: userId, courseId } = req.params;

		try {
			
			// Call the calculateCourseProgress method which includes feedback trigger checking
			const result = await store.calculateCourseProgress(
				parseInt(userId),
				parseInt(courseId)
			);


			// Return the result (could be just progress number or object with feedbackTrigger)
			return res.status(200).json(result);
		} catch (error) {
			console.error('Calculate course progress with feedback error:', error);
			return res.status(500).json({ error: 'Failed to calculate course progress' });
		}
	};

	// Import authentication middleware
	const {
		authenticationToken,
		authenticateUserId,
		requireAdmin,
	} = require('../middleware/auth');

	/**
	 * A member's answer to "What would you like to learn?" (the sign-in pop-up)
	 * PUT /user/:id/learning-interest { interest }
	 */
	const setLearningInterest = async (req, res) => {
		const interest = req.body?.interest;
		if (!LEARNING_INTERESTS.includes(interest)) {
			return res.status(400).json({ error: 'Choose Xingyiquan, Taijiquan, Neigong or Not sure' });
		}
		try {
			const saved = await store.setLearningInterest(parseInt(req.params.id, 10), interest);
			if (!saved) return res.status(404).json({ error: 'User not found' });
			return res.status(200).json(saved);
		} catch (error) {
			console.error('Set learning interest error:', error);
			return res.status(500).json({ error: 'Failed to save your answer' });
		}
	};

	/**
	 * Admin: how many members want to learn each art
	 * GET /admin/learning-interests
	 */
	const learningInterestCounts = async (req, res) => {
		try {
			return res.status(200).json(await store.learningInterestCounts());
		} catch (error) {
			console.error('Learning interest counts error:', error);
			return res.status(500).json({ error: 'Failed to load learning interests' });
		}
	};

	// Define routes
	app.post('/verify/users', authenticationToken, index);
	app.post('/verify/user/:id', authenticationToken, show);
	app.post('/create/user', rateLimit({ windowMs: 60 * 60 * 1000, max: 10 }), create);
	app.put('/user/:id', authenticateUserId, update);
	app.put('/user/:id/learning-interest', authenticateUserId, setLearningInterest);
	app.get('/admin/learning-interests', authenticationToken, requireAdmin, learningInterestCounts);
	// Who chose one answer (or 'unanswered')
	app.get('/admin/learning-interests/:interest', authenticationToken, requireAdmin, async (req, res) => {
		const { interest } = req.params;
		if (interest !== 'unanswered' && !LEARNING_INTERESTS.includes(interest)) {
			return res.status(400).json({ error: 'Unknown answer' });
		}
		try {
			return res.status(200).json(await store.learningInterestMembers(interest));
		} catch (error) {
			console.error('Learning interest members error:', error);
			return res.status(500).json({ error: 'Failed to load members' });
		}
	});
	// The website pings this about once a minute while a signed-in member has it open
	app.post('/me/heartbeat', authenticationToken, async (req, res) => {
		try {
			await store.touchLastSeen(req.user.id);
			return res.status(204).end();
		} catch (error) {
			console.error('Heartbeat error:', error);
			return res.status(500).json({ error: 'Failed to record activity' });
		}
	});
	// Admin: members online now and online today, with who
	app.get('/admin/presence', authenticationToken, requireAdmin, async (req, res) => {
		try {
			return res.status(200).json(await store.presence());
		} catch (error) {
			console.error('Presence error:', error);
			return res.status(500).json({ error: 'Failed to load who is online' });
		}
	});
	app.delete('/user/:id', authenticateUserId, deleteUser);
	app.post('/user/authenticate', rateLimit({ windowMs: 15 * 60 * 1000, max: 20 }), authenticate);

	// Additional routes for new functionality
	app.get('/user/:id/profile', authenticationToken, getUserProfile);
	app.get('/user/:id/courses', authenticateUserId, getUserCourses);
	app.put(
		'/user/:id/course/:courseId/progress',
		authenticateUserId,
		updateCourseProgress
	);
	app.put(
		'/user/:id/course/:courseId/calculate-progress',
		authenticateUserId,
		calculateCourseProgressWithFeedback
	);
	app.get(
		'/user/:id/course/:courseId/lessons/progress',
		authenticationToken,
		getUserLessonProgress
	);

	//enrollment routes
	app.get(
		'/courses/enrollment-counts',
		authenticationToken,
		requireAdmin,
		getCourseEnrollmentCounts
	);
	app.get('/enrollments', authenticationToken, getAllEnrollments);
	app.get('/user/:id/enrollment/:courseId', authenticateUserId, getEnrollment);
	app.get('/user/:id/enrolled/:courseId', authenticateUserId, checkEnrollment);
	app.post('/user/:id/enroll/:courseId', authenticateUserId, enrollInCourse);
	app.delete('/user/:id/enroll/:courseId', authenticateUserId, unenrollFromCourse);

	// Account status routes
	app.post('/user/:id/deactivate', authenticateUserId, deactivateAccount);
	app.post('/admin/user/:id/reactivate', authenticationToken, requireAdmin, reactivateAccount);

	// Admin enrollment routes
	app.post('/admin/user/:id/enroll/:courseId', authenticationToken, requireAdmin, adminEnrollUser);
	app.post('/admin/user/:id/enroll/:courseId/suspend', authenticationToken, requireAdmin, adminSuspendFromCourse);
	app.delete('/admin/user/:id/enroll/:courseId', authenticationToken, requireAdmin, adminUnenrollFromCourse);
	app.post('/admin/user/:id/enroll/:courseId/status', authenticationToken, requireAdmin, toggleEnrollmentStatus);
};

module.exports = users_route;
