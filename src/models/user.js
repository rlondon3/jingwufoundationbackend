require('dotenv').config();
const bcrypt = require('bcryptjs');
const Joi = require('joi');
const WelcomeMessageService = require('../utilis/welcomeMessageService');

const { SALT_ROUNDS, PEPPER } = process.env;

/** "What would you like to learn?": sign-up and the sign-in pop-up */
const LEARNING_INTERESTS = ['xingyiquan', 'taijiquan', 'neigong', 'not_sure'];

/** Seen this recently counts as online now (the website pings every minute) */
const ONLINE_MINUTES = 2;

class UserStore {
	constructor(pool) {
		this.pool = pool;
	}

	async index() {
		try {
			const sql = 'SELECT * FROM users;';
			const res = await this.pool.query(sql);
			return res.rows;
		} catch (error) {
			throw new Error(`Can't retrieve users: ${error}`);
		}
	}

	async show(id) {
		try {
			const sql = 'SELECT * FROM users WHERE id=($1);';
			const res = await this.pool.query(sql, [id]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Can't find user: ${error}`);
		}
	}

	/** A member's answer to "What would you like to learn?" */
	async setLearningInterest(id, interest) {
		const res = await this.pool.query(
			`UPDATE users SET learning_interest = $2, learning_interest_at = now()
			 WHERE id = $1 RETURNING id, learning_interest, learning_interest_at`,
			[id, interest]
		);
		return res.rows[0];
	}

	/** The members behind one answer ('unanswered' for those who haven't), newest answer first */
	async learningInterestMembers(interest) {
		const res = await this.pool.query(
			`SELECT id, name, username, email, learning_interest_at AS answered_at, created_at AS joined_at
			 FROM users
			 WHERE NOT is_admin AND ${interest === 'unanswered' ? 'learning_interest IS NULL' : 'learning_interest = $1'}
			 ORDER BY learning_interest_at DESC NULLS LAST, created_at DESC`,
			interest === 'unanswered' ? [] : [interest]
		);
		return res.rows;
	}

	/** A signed-in member has the site open (the website pings about once a minute) */
	async touchLastSeen(userId) {
		await this.pool.query('UPDATE users SET last_seen_at = NOW() WHERE id = $1', [userId]);
	}

	/**
	 * Members seen today (since midnight Pacific), most recent first, and those
	 * online now: seen within the last ONLINE_MINUTES. Admins not counted.
	 */
	async presence() {
		const res = await this.pool.query(
			`SELECT id, name, username, email, avatar, last_seen_at,
			        last_seen_at >= NOW() - make_interval(mins => $1) AS online
			 FROM users
			 WHERE NOT is_admin
			   AND last_seen_at >= (date_trunc('day', NOW() AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'America/Los_Angeles')
			 ORDER BY last_seen_at DESC`,
			[ONLINE_MINUTES]
		);
		const today = res.rows.map(({ online, ...u }) => u);
		return { online: today.filter((_, i) => res.rows[i].online), today, online_minutes: ONLINE_MINUTES };
	}

	/** How many members chose each, plus those who haven't answered (admins not counted) */
	async learningInterestCounts() {
		const res = await this.pool.query(
			`SELECT COALESCE(learning_interest, 'unanswered') AS interest, COUNT(*)::int AS count
			 FROM users WHERE NOT is_admin GROUP BY 1`
		);
		const counts = { xingyiquan: 0, taijiquan: 0, neigong: 0, not_sure: 0, unanswered: 0 };
		for (const row of res.rows) counts[row.interest] = row.count;
		return counts;
	}

	async create(user) {
		try {
			const sql = `
        INSERT INTO users (name, email, avatar, username, password, is_admin, city, country, martial_art, experience, current_courses,
          learning_interest, learning_interest_at, first_name, last_name, feedback_consent, feedback_consent_at, terms_version)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::text, CASE WHEN $12::text IS NULL THEN NULL ELSE now() END,
          $13, $14, $15::boolean, CASE WHEN $15::boolean THEN now() ELSE NULL END, $16)
        RETURNING *
      `;

			const hash = bcrypt.hashSync(
				user.password + `${PEPPER}`,
				parseInt(`${SALT_ROUNDS}`)
			);

			const res = await this.pool.query(sql, [
				user.name,
				user.email,
				user.avatar,
				user.username,
				hash,
				user.is_admin,
				user.city,
				user.country,
				user.martial_art,
				user.experience,
				user.current_courses || [],
				user.learning_interest || null,
				user.first_name || null,
				user.last_name || null,
				user.feedback_consent === true,
				user.terms_version || null,
			]);

			// Create privacy settings for new user
			const privacySql = `
        INSERT INTO privacy_settings (user_id, profile, progress, courses) 
        VALUES ($1, $2, $3, $4) RETURNING *
      `;

			await this.pool.query(privacySql, [
				res.rows[0].id,
				user.privacy?.profile || 'public',
				user.privacy?.progress || 'public',
				user.privacy?.courses || 'public',
			]);

			
			// Send welcome message to new user (async, don't block registration)
			const newUser = res.rows[0];
			if (!newUser.is_admin) { // Only send welcome messages to regular users, not admins
				const welcomeService = new WelcomeMessageService(this.pool);
				setImmediate(() => {
					welcomeService.sendWelcomeMessage(newUser).catch(err => {
						console.error('Failed to send welcome message:', err);
					});
				});
			}
			
			return newUser;
		} catch (error) {
			throw new Error(`Could not add user: ${error}`);
		}
	}

	async update(user, id) {
		try {
			const sql = `
        UPDATE users SET 
          name=($1), 
          email=($2), 
          avatar=($3), 
          username=($4),
          password=COALESCE($5, password),
          is_admin=($6), 
          city=($7), 
          country=($8), 
          martial_art=($9), 
          experience=($10), 
          current_courses=($11),
          first_name=COALESCE($13, first_name),
          last_name=COALESCE($14, last_name),
          updated_at=CURRENT_TIMESTAMP
        WHERE id=($12) RETURNING *
      `;

			// No password given means keep the current one
			const hash = user.password
				? bcrypt.hashSync(user.password + `${PEPPER}`, parseInt(`${SALT_ROUNDS}`))
				: null;

			const res = await this.pool.query(sql, [
				user.name,
				user.email,
				user.avatar,
				user.username,
				hash,
				user.is_admin,
				user.city,
				user.country,
				user.martial_art,
				user.experience,
				user.current_courses || [],
				id,
				user.first_name ?? null,
				user.last_name ?? null,
			]);

			// Update privacy settings if provided
			if (user.privacy) {
				const privacySql = `
          UPDATE privacy_settings SET 
            profile=($1), 
            progress=($2), 
            courses=($3),
            updated_at=CURRENT_TIMESTAMP
          WHERE user_id=($4)
        `;

				await this.pool.query(privacySql, [
					user.privacy.profile,
					user.privacy.progress,
					user.privacy.courses,
					id,
				]);
			}

			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not update user: ${error}`);
		}
	}

	async delete(id) {
		try {
			const sql = 'DELETE FROM users WHERE id=($1) RETURNING *;';
			const res = await this.pool.query(sql, [id]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not delete user: ${error}`);
		}
	}

	async getUserWithPrivacy(id) {
		try {
			const sql = `
        SELECT 
          u.*,
          p.profile AS privacy_profile,
          p.progress AS privacy_progress,
          p.courses AS privacy_courses
        FROM users u
        LEFT JOIN privacy_settings p ON u.id = p.user_id
        WHERE u.id = $1
      `;

			const res = await this.pool.query(sql, [id]);

			if (res.rows.length === 0) {
				return null;
			}

			const user = res.rows[0];
			const privacyObject = {
				profile: user.privacy_profile || 'public',
				progress: user.privacy_progress || 'public',
				courses: user.privacy_courses || 'public',
			};
			return {
				...user,
				privacy: privacyObject,
			};
		} catch (error) {
			throw new Error(`Could not get user with privacy: ${error}`);
		}
	}

	async getUserCourses(userId) {
		try {
			// courseId / courseName / startDate are what the community cards
			// read; startDate is the calendar day (no time, so no time-zone shift)
			const sql = `
        SELECT uc.*,
               uc.course_id::text AS "courseId",
               COALESCE(c.title, 'A removed course') AS "courseName",
               COALESCE(c.is_series, false) AS "isSeries",
               to_char(COALESCE(uc.start_date, uc.created_at::date), 'YYYY-MM-DD') AS "startDate"
        FROM user_courses uc
        LEFT JOIN courses c ON c.id = uc.course_id
        WHERE uc.user_id = $1 AND uc.is_active = true
        ORDER BY uc.start_date DESC
      `;

			const res = await this.pool.query(sql, [userId]);
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get user courses: ${error}`);
		}
	}

	async getCourseEnrollmentCounts() {
		try {
			const sql = `
				SELECT 
					c.id as course_id,
					c.title as course_title,
					c.description as course_description,
					COUNT(uc.user_id) as enrollment_count,
					COUNT(CASE WHEN uc.progress = 100 THEN 1 END) as completed_count,
					COUNT(CASE WHEN uc.progress < 100 THEN 1 END) as active_count
				FROM courses c
				LEFT JOIN user_courses uc ON c.id = uc.course_id
				GROUP BY c.id, c.title, c.description
				ORDER BY enrollment_count DESC
			`;

			const res = await this.pool.query(sql);
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get course enrollment counts: ${error}`);
		}
	}

	async getAllEnrollments() {
		try {
			const sql = `
				SELECT 
					uc.*,
					u.name as user_name,
					u.username,
					u.email,
					u.avatar as user_avatar,
					u.last_login,
					c.title as course_title,
					c.description as course_description,
					-- What they paid for the course (after any coupon), from Stripe or PayPal; null if not bought
					paid.amount_paid
				FROM user_courses uc
				LEFT JOIN users u ON uc.user_id = u.id
				LEFT JOIN courses c ON uc.course_id = c.id
				LEFT JOIN LATERAL (
					SELECT COALESCE(so.amount_total / 100.0, po.amount_value, o.course_price) AS amount_paid
					FROM orders o
					LEFT JOIN stripe_orders so ON so.checkout_session_id = o.stripe_checkout_session_id
					LEFT JOIN paypal_orders po ON po.paypal_order_id = o.paypal_order_id
					WHERE o.user_id = uc.user_id AND o.course_id = uc.course_id
					  AND o.order_status = 'completed' AND NOT COALESCE(o.is_add_on, FALSE) AND o.resource_id IS NULL
					ORDER BY o.completed_at DESC NULLS LAST, o.id DESC
					LIMIT 1
				) paid ON TRUE
				ORDER BY uc.start_date DESC
			`;

			const res = await this.pool.query(sql);
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get all enrollments: ${error}`);
		}
	}

	async getEnrollment(userId, courseId) {
		try {
			const sql = `
				 SELECT 
                uc.*,
                u.name as user_name,
                u.username,
                u.email,
                u.avatar as user_avatar,
                c.title as course_title,
                c.description as course_description
				FROM user_courses uc
				JOIN users u ON uc.user_id = u.id
				LEFT JOIN courses c ON uc.course_id = c.id
				WHERE uc.user_id = $1 AND uc.course_id = $2
			`;

			const res = await this.pool.query(sql, [userId, courseId]);
			return res.rows[0] || null;
		} catch (error) {
			throw new Error(`Could not get enrollment: ${error}`);
		}
	}

	async enrollUserInCourse(userId, courseId, startDate) {
		try {
			console.log('🚨 ENROLLMENT HAPPENING - enrollUserInCourse called:', {
				userId,
				courseId,
				startDate,
				stack: new Error().stack
			});
			
			// An enrollment the Series membership gave becomes a direct one
			const sql = `
        INSERT INTO user_courses (user_id, course_id, start_date, progress, is_active) 
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (user_id, course_id) DO UPDATE
          SET is_active = true, granted_by_membership = false, membership_modules = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE user_courses.granted_by_membership
        RETURNING *
      `;

			const res = await this.pool.query(sql, [userId, courseId, startDate, 0, true]);
			if (!res.rows[0]) throw new Error('User is already enrolled in this course');
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not enroll user in course: ${error}`);
		}
	}

	async isUserEnrolled(userId, courseId) {
		try {
			const sql = `
				SELECT COUNT(*) FROM user_courses 
				WHERE user_id = $1 AND course_id = $2 AND is_active = true
			`;

			const res = await this.pool.query(sql, [userId, courseId]);
			return parseInt(res.rows[0].count) > 0;
		} catch (error) {
			throw new Error(`Could not check enrollment: ${error}`);
		}
	}

	/** Enrolled other than through a Series membership that has ended (active, or bought/given directly) */
	async hasOwnEnrollment(userId, courseId) {
		const res = await this.pool.query(
			`SELECT 1 FROM user_courses
			 WHERE user_id = $1 AND course_id = $2 AND (is_active OR NOT granted_by_membership)
			   AND NOT (granted_by_membership AND membership_modules IS NOT NULL)`,
			[userId, courseId]
		);
		return res.rowCount > 0;
	}

	async isUserEnrolledAny(userId, courseId) {
		try {
			const sql = `
				SELECT COUNT(*) FROM user_courses 
				WHERE user_id = $1 AND course_id = $2
			`;

			const res = await this.pool.query(sql, [userId, courseId]);
			return parseInt(res.rows[0].count) > 0;
		} catch (error) {
			throw new Error(`Could not check enrollment: ${error}`);
		}
	}

	async updateEnrollmentStatus(userId, courseId, isActive) {
		try {
			const sql = `
				UPDATE user_courses 
				SET is_active = $3, updated_at = CURRENT_TIMESTAMP
				WHERE user_id = $1 AND course_id = $2 
				RETURNING *
			`;

			const res = await this.pool.query(sql, [userId, courseId, isActive]);
			
			if (res.rows.length === 0) {
				throw new Error('Enrollment not found');
			}
			
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not update enrollment status: ${error}`);
		}
	}

	async suspendUserFromCourse(userId, courseId) {
		try {
			const sql = `
				UPDATE user_courses 
				SET is_active = false, updated_at = CURRENT_TIMESTAMP
				WHERE user_id = $1 AND course_id = $2 
				RETURNING *
			`;

			const res = await this.pool.query(sql, [userId, courseId]);
			return res.rows[0] || null;
		} catch (error) {
			throw new Error(`Could not suspend user from course: ${error}`);
		}
	}

	async unenrollUserFromCourse(userId, courseId) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');

			// Delete user's lesson progress data for this course
			await client.query(`
				DELETE FROM user_lesson_progress 
				WHERE user_id = $1 
				AND lesson_id IN (
					SELECT l.id FROM lessons l 
					JOIN modules m ON l.module_id = m.id 
					WHERE m.course_id = $2
				)
			`, [userId, courseId]);

			// Delete user's quiz responses for this course
			await client.query(`
				DELETE FROM user_quiz_responses 
				WHERE user_id = $1 
				AND lesson_id IN (
					SELECT l.id FROM lessons l 
					JOIN modules m ON l.module_id = m.id 
					WHERE m.course_id = $2
				)
			`, [userId, courseId]);

			// Delete user's guided feedback responses for this course
			// Note: We preserve reviews as they are valuable course feedback data
			await client.query(`
				DELETE FROM course_feedback_responses 
				WHERE user_id = $1 
				AND review_id IN (
					SELECT r.id FROM reviews r 
					WHERE r.user_id = $1 AND r.course_id = $2
				)
			`, [userId, courseId]);

			// Finally, delete the main enrollment record
			const enrollmentResult = await client.query(`
				DELETE FROM user_courses 
				WHERE user_id = $1 AND course_id = $2 
				RETURNING *
			`, [userId, courseId]);

			await client.query('COMMIT');
			return enrollmentResult.rows[0] || null;
		} catch (error) {
			await client.query('ROLLBACK');
			throw new Error(`Could not unenroll user from course: ${error}`);
		} finally {
			client.release();
		}
	}

	async updateCourseProgress(userId, courseId, progress) {
		try {
			const sql = `
        UPDATE user_courses SET 
          progress = $1,
          completed_date = CASE WHEN $1 = 100 THEN CURRENT_DATE ELSE completed_date END,
          updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $2 AND course_id = $3 
        RETURNING *
      `;

			const res = await this.pool.query(sql, [progress, userId, courseId]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not update course progress: ${error}`);
		}
	}

	async emailExists(email) {
		try {
			const sql = 'SELECT COUNT(*) FROM users WHERE email = $1';
			const res = await this.pool.query(sql, [email]);
			if (res.rows) {
				return parseInt(res.rows[0].count) > 0;
			}
			return false;
		} finally {
		}
	}

	async authenticate(username, password) {
		try {
			const sql = 'SELECT * FROM users WHERE username=($1)';
			const res = await this.pool.query(sql, [username]);

			if (res.rows.length) {
				const user = res.rows[0];
				
				// Check if account is active
				if (!user.is_active) {
					throw new Error('Account has been deactivated. Please contact support for reactivation.');
				}
				
				const isValid = bcrypt.compareSync(
					password + `${PEPPER}`,
					user.password
				);
				if (isValid) {
					// Update last_login timestamp on successful authentication
					const updateSql = 'UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *';
					const updateRes = await this.pool.query(updateSql, [user.id]);
					
					// Return user with updated last_login
					return updateRes.rows[0];
				}
			} else {
				return null;
			}
		} catch (error) {
			throw new Error(`Could not authenticate: ${error}`);
		}
	}

	async usernameExists(username) {
		try {
			const sql = 'SELECT COUNT(*) FROM users WHERE username = $1';
			const res = await this.pool.query(sql, [username]);
			if (res.rows) {
				return parseInt(res.rows[0].count) > 0;
			}
			return false;
		} finally {
		}
	}

	async getAdmins() {
		try {
			const sql = 'SELECT * FROM users WHERE is_admin = true;';
			const res = await this.pool.query(sql);
			return res.rows;
		} catch (error) {
			throw new Error(`Can't retrieve admins: ${error}`);
		}
	}

	async getStudents() {
		try {
			const sql = 'SELECT * FROM users WHERE is_admin = false;';
			const res = await this.pool.query(sql);
			return res.rows;
		} catch (error) {
			throw new Error(`Can't retrieve students: ${error}`);
		}
	}

	async calculateCourseProgress(userId, courseId) {
		try {
			const sql = `
				SELECT 
					COUNT(l.id) as total_lessons,
					COUNT(ulp.id) FILTER (WHERE ulp.completed = true) as completed_lessons,
					CASE 
						WHEN COUNT(l.id) > 0 
						THEN ROUND((COUNT(ulp.id) FILTER (WHERE ulp.completed = true) * 100.0 / COUNT(l.id))::numeric, 0)
						ELSE 0 
					END as calculated_progress
				FROM courses c
				JOIN modules m ON c.id = m.course_id
				JOIN lessons l ON m.id = l.module_id
				LEFT JOIN user_lesson_progress ulp ON l.id = ulp.lesson_id AND ulp.user_id = $1
				WHERE c.id = $2
				GROUP BY c.id
			`;

			const res = await this.pool.query(sql, [userId, courseId]);

			const result = res.rows[0];
			if (result) {
				const newProgress = parseInt(result.calculated_progress);
				console.log(`[GUIDED FEEDBACK DEBUG] calculateCourseProgress - User ${userId}, Course ${courseId}, Progress ${newProgress}%`);
				
				// Update the user_courses table with calculated progress
				await this.updateCourseProgress(
					userId,
					courseId,
					newProgress
				);
				
				// Check for feedback triggers after progress update
				try {
					const { GuidedFeedbackStore } = require('./guidedFeedback');
					const feedbackStore = new GuidedFeedbackStore(this.pool);
					
					console.log(`[GUIDED FEEDBACK DEBUG] Checking feedback triggers...`);
					const shouldTrigger = await feedbackStore.shouldTriggerFeedback(
						userId,
						courseId,
						newProgress
					);
					console.log(`[GUIDED FEEDBACK DEBUG] shouldTrigger result:`, shouldTrigger);
					
					if (shouldTrigger) {
						console.log(`[GUIDED FEEDBACK DEBUG] Returning feedback trigger data:`, shouldTrigger);
						// Return progress with feedback trigger info
						return {
							progress: newProgress,
							feedbackTrigger: shouldTrigger
						};
					} else {
						console.log(`[GUIDED FEEDBACK DEBUG] No feedback trigger needed for this progress level`);
					}
				} catch (feedbackError) {
					console.error('[GUIDED FEEDBACK DEBUG] Error checking feedback triggers:', feedbackError);
					console.warn('Failed to check feedback triggers:', feedbackError.message);
					// Don't fail progress update if feedback check fails
				}
				
				return newProgress;
			}

			return 0;
		} catch (error) {
			throw new Error(`Could not calculate course progress: ${error}`);
		}
	}

	async updateUserStatus(userId, isActive) {
		try {
			const sql = `
				UPDATE users 
				SET is_active = $2, updated_at = CURRENT_TIMESTAMP 
				WHERE id = $1 
				RETURNING id, name, email, username, is_admin, is_active
			`;

			const res = await this.pool.query(sql, [userId, isActive]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not update user status: ${error}`);
		}
	}
}

function handleUserErrors(user) {
	const userSchema = Joi.object({
		name: Joi.string().required(),
		email: Joi.string().email().required(),
		avatar: Joi.string().uri({ scheme: ['https', 'http'] }).max(1000).allow(''),
		username: Joi.string().required(),
		password: Joi.string()
			.optional()
			.pattern(
				/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/
			)
			.message(
				'Password must be at least 8 characters long, contain one uppercase letter, one lowercase letter, one number, and one special character'
			),
		is_admin: Joi.boolean().default(false),
		city: Joi.string().required(),
		country: Joi.string().required(),
		// Sign-up no longer asks it (it asks learning_interest); Settings still can
		martial_art: Joi.string().allow('').required(),
		experience: Joi.number().integer().min(0).max(100).required(),
		learning_interest: Joi.string().valid(...LEARNING_INTERESTS).allow(null).optional(),
		// Feedback license: checked in utilis/publicName (letters, spaces, hyphens, apostrophes)
		first_name: Joi.string().max(40).optional(),
		last_name: Joi.string().max(40).optional(),
		feedback_consent: Joi.boolean().optional(),
		terms_version: Joi.string().max(20).optional(),
		current_courses: Joi.array().items(Joi.number().integer()).default([]),
		privacy: Joi.object({
			profile: Joi.string().valid('public', 'private').default('public'),
			progress: Joi.string().valid('public', 'private').default('public'),
			courses: Joi.string().valid('public', 'private').default('public'),
		}).optional(),
	});
	return userSchema.validate(user);
}

module.exports = { UserStore, handleUserErrors, LEARNING_INTERESTS };
