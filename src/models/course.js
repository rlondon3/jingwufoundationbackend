require('dotenv').config();
const Joi = require('joi');

/**
 * CourseStore handles all course-related database operations
 * Manages courses, modules, lessons, features, and user progress tracking
 */
class CourseStore {
	constructor(pool) {
		this.pool = pool;
	}

	// ========================
	// COURSE OPERATIONS
	// ========================

	/**
	 * Get all courses with basic info (both published and unpublished)
	 */
	async index() {
		try {
			
			const sql = `
        SELECT c.*, COUNT(m.id) as module_count 
        FROM courses c 
        LEFT JOIN modules m ON c.id = m.course_id 
        GROUP BY c.id 
        ORDER BY c.created_at DESC
      `;
			const client = await this.pool.connect();
			const res = await client.query(sql);
			client.release();
			return res.rows;
		} catch (error) {
			throw new Error(`Can't retrieve courses: ${error}`);
		}
	}

	/**
	 * Get single course with full details (modules, lessons, features)
	 */
	async show(id) {
		try {
			
			const client = await this.pool.connect();

			// Get course basic info
			const courseSql = 'SELECT * FROM courses WHERE id = $1';
			const courseRes = await client.query(courseSql, [id]);

			if (courseRes.rows.length === 0) {
				client.release();
				return null;
			}

			const course = courseRes.rows[0];

			// Get course features
			const featuresSql = `
				SELECT cf.* FROM course_features cf
				JOIN course_course_features ccf ON cf.id = ccf.feature_id
				WHERE ccf.course_id = $1
			`;
			const featuresRes = await client.query(featuresSql, [id]);

			// Get modules with lessons (NOW INCLUDING content fields)
			const modulesSql = `
				SELECT m.*, 
					   JSON_AGG(
						 JSON_BUILD_OBJECT(
						   'id', l.id,
						   'title', l.title,
						   'lesson_type', l.lesson_type,
						   'content_url', l.content_url,
						   'content_text', l.content_text,
						   'duration_minutes', l.duration_minutes,
						   'order_sequence', l.order_sequence,
						   'is_required', l.is_required
						 ) ORDER BY l.order_sequence
					   ) as lessons
				FROM modules m
				LEFT JOIN lessons l ON m.id = l.module_id
				WHERE m.course_id = $1
				GROUP BY m.id
				ORDER BY m.order_sequence
			`;
			const modulesRes = await client.query(modulesSql, [id]);

			client.release();

			return {
				...course,
				features: featuresRes.rows,
				modules: modulesRes.rows,
			};
		} catch (error) {
			throw new Error(`Can't find course: ${error}`);
		}
	}

	/**
	 * Create new course
	 */
	async create(course) {
		try {
			const client = await this.pool.connect();

			const sql = `
  INSERT INTO courses (title, category, description, thumbnail_url, instructor_name, 
                     skill_level, language, estimated_hours, regular_price, 
                     prerequisites, learning_objectives, is_published, is_series, coming_soon,
                     thumbnail_focus)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
          COALESCE($15, '50% 50%')) RETURNING *
`;

			const res = await client.query(sql, [
				course.title,
				course.category,
				course.description,
				course.thumbnail_url,
				course.instructor_name,
				course.skill_level,
				course.language,
				course.estimated_hours,
				course.regular_price,
				course.prerequisites,
				course.learning_objectives,
				course.is_published !== undefined ? course.is_published : true,
				course.is_series || false, // ADD THIS
				course.coming_soon === true,
				course.thumbnail_focus || null,
			]);

			client.release();
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not create course: ${error}`);
		}
	}

	/**
	 * Update existing course
	 */
	async update(course, id) {
		try {
			const sql = `
  UPDATE courses SET 
    title=$1, category=$2, description=$3, thumbnail_url=$4, 
    instructor_name=$5, skill_level=$6, language=$7, estimated_hours=$8, 
    regular_price=$9, prerequisites=$10, learning_objectives=$11, 
    is_published=$12, is_series=$13, coming_soon=$14,
    thumbnail_focus=COALESCE($15, thumbnail_focus), updated_at=CURRENT_TIMESTAMP
  WHERE id=$16 RETURNING *
`;

			const client = await this.pool.connect();
			const res = await client.query(sql, [
				course.title,
				course.category,
				course.description,
				course.thumbnail_url,
				course.instructor_name,
				course.skill_level,
				course.language,
				course.estimated_hours,
				course.regular_price,
				course.prerequisites,
				course.learning_objectives,
				course.is_published,
				course.is_series,
				course.coming_soon === true,
				course.thumbnail_focus || null,
				id,
			]);

			client.release();
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not update course: ${error}`);
		}
	}

	/**
	 * Delete course (and all related modules/lessons)
	 */
	async delete(id) {
		try {
			const sql = 'DELETE FROM courses WHERE id=$1 RETURNING *';
			const client = await this.pool.connect();
			const res = await client.query(sql, [id]);
			client.release();
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not delete course: ${error}`);
		}
	}

	// ========================
	// MODULE OPERATIONS
	// ========================

	/**
	 * Create new module for a course
	 */
	async createModule(module) {
		try {
			const sql = `
        INSERT INTO modules (course_id, title, description, order_sequence)
        VALUES ($1, $2, $3, $4) RETURNING *
      `;

			const client = await this.pool.connect();
			const res = await client.query(sql, [
				module.course_id,
				module.title,
				module.description,
				module.order_sequence,
			]);

			client.release();
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not create module: ${error}`);
		}
	}

	/**
	 * Update existing module
	 */
	async updateModule(module, id) {
		try {
			const sql = `
			UPDATE modules SET 
			  title=$1, description=$2, updated_at=CURRENT_TIMESTAMP
			WHERE id=$3 RETURNING *
		  `;

			const client = await this.pool.connect();
			const res = await client.query(sql, [
				module.title,
				module.description,
				id,
			]);

			client.release();
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not update module: ${error}`);
		}
	}

	/**
	 * Delete module (and all related lessons)
	 */
	async deleteModule(id) {
		try {
			const sql = 'DELETE FROM modules WHERE id=$1 RETURNING *';
			const client = await this.pool.connect();
			const res = await client.query(sql, [id]);
			client.release();
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not delete module: ${error}`);
		}
	}

	// ========================
	// LESSON OPERATIONS
	// ========================

	/**
	 * Create new lesson for a module
	 */
	async createLesson(lesson) {
		try {
			const sql = `
        INSERT INTO lessons (module_id, title, lesson_type, content_url, 
                           content_text, duration_minutes, order_sequence, is_required)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *
      `;

			const client = await this.pool.connect();
			const res = await client.query(sql, [
				lesson.module_id,
				lesson.title,
				lesson.lesson_type,
				lesson.content_url,
				lesson.content_text,
				lesson.duration_minutes || 0,
				lesson.order_sequence,
				lesson.is_required !== false,
			]);

			client.release();
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not create lesson: ${error}`);
		}
	}

	/**
	 * Get all lessons for a course with their order sequences
	 */
	async getLessonsByCourse(courseId) {
		try {
			const sql = `
            SELECT 
                l.*,
                m.title as module_title,
                m.order_sequence as module_order
            FROM lessons l
            JOIN modules m ON l.module_id = m.id
            WHERE m.course_id = $1
            ORDER BY m.order_sequence, l.order_sequence
        `;

			const client = await this.pool.connect();
			const res = await client.query(sql, [courseId]);
			client.release();
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get lessons by course: ${error}`);
		}
	}

	/**
	 * Get all lessons for a specific module
	 */
	async getLessonsByModule(moduleId) {
		try {
			const sql = `
            SELECT * FROM lessons 
            WHERE module_id = $1 
            ORDER BY order_sequence
        `;

			const client = await this.pool.connect();
			const res = await client.query(sql, [moduleId]);
			client.release();
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get lessons by module: ${error}`);
		}
	}

	/**
	 * Get the next order sequence for a new lesson in a module
	 */
	async getNextLessonOrderSequence(moduleId) {
		try {
			const sql = `
            SELECT COALESCE(MAX(order_sequence), 0) + 1 as next_order
            FROM lessons 
            WHERE module_id = $1
        `;

			const client = await this.pool.connect();
			const res = await client.query(sql, [moduleId]);
			client.release();
			return res.rows[0].next_order;
		} catch (error) {
			throw new Error(`Could not get next lesson order sequence: ${error}`);
		}
	}

	/**
	 * Reorder lessons in a module
	 * Takes an array of {lessonId, newOrder} pairs
	 */
	async reorderLessons(moduleId, lessonOrders) {
		const client = await this.pool.connect();
		try {
			// Start transaction
			await client.query('BEGIN');

			// (module_id, order_sequence) is unique, so park the moved lessons on
			// negative positions first; otherwise two lessons briefly share one
			await client.query(
				'UPDATE lessons SET order_sequence = -order_sequence WHERE module_id = $1 AND id = ANY($2)',
				[moduleId, lessonOrders.map(({ lessonId }) => lessonId)]
			);

			// Update each lesson's order
			for (const { lessonId, newOrder } of lessonOrders) {
				await client.query(
					'UPDATE lessons SET order_sequence = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND module_id = $3',
					[newOrder, lessonId, moduleId]
				);
			}

			await client.query('COMMIT');
			client.release();

			return true;
		} catch (error) {
			await client.query('ROLLBACK');
			client.release();
			throw new Error(`Could not reorder lessons: ${error}`);
		}
	}

	/**
	 * Move a lesson into another module of the same course at a 0-based
	 * position (clamped). Both modules are renumbered 1..n in one transaction.
	 * Progress, quiz answers etc. reference the lesson, so they move with it.
	 * Returns { sourceModuleId, targetModuleId } or null if the lesson or
	 * module is missing; throws { status: 400 } when the course differs.
	 */
	async moveLesson(lessonId, targetModuleId, position) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			const { rows: [lesson] } = await client.query(
				`SELECT l.module_id, m.course_id FROM lessons l
				 JOIN modules m ON m.id = l.module_id WHERE l.id = $1 FOR UPDATE OF l`,
				[lessonId]
			);
			const { rows: [target] } = await client.query(
				'SELECT id, course_id FROM modules WHERE id = $1 FOR UPDATE',
				[targetModuleId]
			);
			if (!lesson || !target) {
				await client.query('ROLLBACK');
				return null;
			}
			if (target.course_id !== lesson.course_id) {
				const err = new Error('A lesson can only move to a module in the same course');
				err.status = 400;
				throw err;
			}
			const sourceModuleId = lesson.module_id;
			const ordered = async (moduleId) =>
				(
					await client.query(
						'SELECT id FROM lessons WHERE module_id = $1 AND id <> $2 ORDER BY order_sequence, id',
						[moduleId, lessonId]
					)
				).rows.map((r) => r.id);

			const targetIds = await ordered(targetModuleId);
			const at = Math.max(0, Math.min(Number.isInteger(position) ? position : targetIds.length, targetIds.length));
			targetIds.splice(at, 0, lessonId);
			const lists = [[targetModuleId, targetIds]];
			if (sourceModuleId !== targetModuleId) lists.push([sourceModuleId, await ordered(sourceModuleId)]);

			// (module_id, order_sequence) is unique: park everything on -id first
			await client.query(
				'UPDATE lessons SET order_sequence = -id WHERE module_id = ANY($1) OR id = $2',
				[lists.map(([m]) => m), lessonId]
			);
			await client.query(
				'UPDATE lessons SET module_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
				[targetModuleId, lessonId]
			);
			for (const [moduleId, ids] of lists) {
				await client.query(
					`UPDATE lessons l SET order_sequence = o.n
					 FROM unnest($1::int[]) WITH ORDINALITY AS o(id, n)
					 WHERE l.id = o.id AND l.module_id = $2`,
					[ids, moduleId]
				);
			}
			await client.query('COMMIT');
			return { sourceModuleId, targetModuleId };
		} catch (error) {
			await client.query('ROLLBACK');
			throw error;
		} finally {
			client.release();
		}
	}

	/**
	 * Reorder modules in a course
	 */
	async reorderModules(courseId, moduleOrders) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');

			// (course_id, order_sequence) is unique; park on negatives first, as for lessons
			await client.query(
				'UPDATE modules SET order_sequence = -order_sequence WHERE course_id = $1 AND id = ANY($2)',
				[courseId, moduleOrders.map(({ moduleId }) => moduleId)]
			);

			for (const { moduleId, newOrder } of moduleOrders) {
				await client.query(
					'UPDATE modules SET order_sequence = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND course_id = $3',
					[newOrder, moduleId, courseId]
				);
			}

			await client.query('COMMIT');
			client.release();

			return true;
		} catch (error) {
			await client.query('ROLLBACK');
			client.release();
			throw new Error(`Could not reorder modules: ${error}`);
		}
	}

	/**
	 * Update existing lesson
	 */
	async updateLesson(lesson, id) {
		try {
			const sql = `
        UPDATE lessons SET 
          title=$1, lesson_type=$2, content_url=$3, content_text=$4, 
          duration_minutes=$5, order_sequence=$6, is_required=$7, updated_at=CURRENT_TIMESTAMP
        WHERE id=$8 RETURNING *
      `;

			const client = await this.pool.connect();
			const res = await client.query(sql, [
				lesson.title,
				lesson.lesson_type,
				lesson.content_url,
				lesson.content_text,
				lesson.duration_minutes,
				lesson.order_sequence,
				lesson.is_required,
				id,
			]);

			client.release();
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not update lesson: ${error}`);
		}
	}

	/**
	 * Delete lesson
	 */
	async deleteLesson(id) {
		try {
			const sql = 'DELETE FROM lessons WHERE id=$1 RETURNING *';
			const client = await this.pool.connect();
			const res = await client.query(sql, [id]);
			client.release();
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not delete lesson: ${error}`);
		}
	}

	async storeQuizResponses(userId, lessonId, responses, attemptNumber = 1) {
		try {
			const client = await this.pool.connect();
			await client.query('BEGIN');

			// Delete existing responses for this attempt (if retaking)
			await client.query(
				'DELETE FROM user_quiz_responses WHERE user_id = $1 AND lesson_id = $2 AND attempt_number = $3',
				[userId, lessonId, attemptNumber]
			);

			// Insert new responses
			const sql = `
				INSERT INTO user_quiz_responses 
				(user_id, lesson_id, question_id, question_text, user_answer, correct_answer, is_correct, attempt_number)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
			`;

			for (const response of responses) {
				await client.query(sql, [
					userId,
					lessonId,
					response.question_id,
					response.question_text,
					response.user_answer,
					response.correct_answer,
					response.is_correct,
					attemptNumber,
				]);
			}

			await client.query('COMMIT');
			client.release();
			return true;
		} catch (error) {
			await client.query('ROLLBACK');
			client.release();
			throw new Error(`Could not store quiz responses: ${error}`);
		}
	}

	/**
	 * Get user's quiz responses for a lesson
	 */
	async getUserQuizResponses(userId, lessonId, attemptNumber = null) {
		try {
			let sql = `
				SELECT * FROM user_quiz_responses 
				WHERE user_id = $1 AND lesson_id = $2
			`;
			const params = [userId, lessonId];

			if (attemptNumber) {
				sql += ' AND attempt_number = $3';
				params.push(attemptNumber);
			}

			sql += ' ORDER BY attempt_number DESC, answered_at';

			const client = await this.pool.connect();
			const res = await client.query(sql, params);
			client.release();
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get quiz responses: ${error}`);
		}
	}

	/**
	 * Get quiz analytics for a lesson (admin)
	 */
	async getQuizAnalytics(lessonId) {
		try {
			const sql = `
				SELECT 
					question_id,
					question_text,
					COUNT(*) as total_responses,
					COUNT(*) FILTER (WHERE is_correct = true) as correct_responses,
					COUNT(*) FILTER (WHERE is_correct = false) as incorrect_responses,
					ROUND(
						(COUNT(*) FILTER (WHERE is_correct = true) * 100.0 / COUNT(*))::numeric, 
						2
					) as success_rate
				FROM user_quiz_responses 
				WHERE lesson_id = $1
				GROUP BY question_id, question_text
				ORDER BY success_rate ASC
			`;

			const client = await this.pool.connect();
			const res = await client.query(sql, [lessonId]);
			client.release();
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get quiz analytics: ${error}`);
		}
	}

	/**
	 * Get user's quiz attempt history for a lesson
	 */
	async getUserQuizAttempts(userId, lessonId) {
		try {
			const sql = `
				SELECT 
					attempt_number,
					COUNT(*) as total_questions,
					COUNT(*) FILTER (WHERE is_correct = true) as correct_answers,
					ROUND(
						(COUNT(*) FILTER (WHERE is_correct = true) * 100.0 / COUNT(*))::numeric, 
						2
					) as score_percentage,
					MIN(answered_at) as attempt_started,
					MAX(answered_at) as attempt_completed
				FROM user_quiz_responses 
				WHERE user_id = $1 AND lesson_id = $2
				GROUP BY attempt_number
				ORDER BY attempt_number DESC
			`;

			const client = await this.pool.connect();
			const res = await client.query(sql, [userId, lessonId]);
			client.release();
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get quiz attempts: ${error}`);
		}
	}

	// ========================
	// PROGRESS TRACKING
	// ========================

	/**
	 * Mark lesson as completed for user
	 */
	async markLessonComplete(
		userId,
		lessonId,
		quizScore = null,
		quizResponses = null
	) {
		try {
			const client = await this.pool.connect();
			await client.query('BEGIN');

			// If this is a quiz lesson and we have responses, store them first
			if (quizResponses && quizResponses.length > 0) {
				// Get the next attempt number
				const attemptSql = `
					SELECT COALESCE(MAX(attempt_number), 0) + 1 as next_attempt
					FROM user_quiz_responses 
					WHERE user_id = $1 AND lesson_id = $2
				`;
				const attemptRes = await client.query(attemptSql, [userId, lessonId]);
				const attemptNumber = attemptRes.rows[0].next_attempt;

				// Store quiz responses
				const responseSql = `
					INSERT INTO user_quiz_responses 
					(user_id, lesson_id, question_id, question_text, user_answer, correct_answer, is_correct, attempt_number)
					VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
				`;

				for (const response of quizResponses) {
					await client.query(responseSql, [
						userId,
						lessonId,
						response.question_id,
						response.question_text,
						response.user_answer,
						response.correct_answer,
						response.is_correct,
						attemptNumber,
					]);
				}
			}

			// Mark lesson as complete
			const sql = `
				INSERT INTO user_lesson_progress (user_id, lesson_id, completed, completed_at, quiz_score)
				VALUES ($1, $2, true, CURRENT_TIMESTAMP, $3)
				ON CONFLICT (user_id, lesson_id) 
				DO UPDATE SET 
				completed = true, 
				completed_at = CURRENT_TIMESTAMP, 
				quiz_score = $3, 
				updated_at = CURRENT_TIMESTAMP
				RETURNING *
			`;

			const res = await client.query(sql, [userId, lessonId, quizScore]);

			await client.query('COMMIT');
			client.release();
			return res.rows[0];
		} catch (error) {
			await client.query('ROLLBACK');
			client.release();
			throw new Error(`Could not mark lesson complete: ${error}`);
		}
	}
	/**
	 * Get user's progress for a course
	 */
	async getUserCourseProgress(userId, courseId) {
		try {
			const sql = `
        SELECT 
          c.title as course_title,
          COUNT(l.id) as total_lessons,
          COUNT(ulp.id) FILTER (WHERE ulp.completed = true) as completed_lessons,
          ROUND(
            (COUNT(ulp.id) FILTER (WHERE ulp.completed = true) * 100.0 / COUNT(l.id))::numeric, 
            2
          ) as progress_percentage
        FROM courses c
        JOIN modules m ON c.id = m.course_id
        JOIN lessons l ON m.id = l.module_id
        LEFT JOIN user_lesson_progress ulp ON l.id = ulp.lesson_id AND ulp.user_id = $1
        WHERE c.id = $2
        GROUP BY c.id, c.title
      `;

			const client = await this.pool.connect();
			const res = await client.query(sql, [userId, courseId]);
			client.release();
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not get course progress: ${error}`);
		}
	}

	/**
	 * Get user's completed lessons for a course
	 */
	async getUserLessonProgress(userId, courseId) {
		try {
			const sql = `
        SELECT 
          ulp.user_id,
          ulp.lesson_id,
          ulp.completed,
          ulp.completed_at,
          ulp.quiz_score,
          l.title as lesson_title,
          l.lesson_type,
          m.id as module_id,
          m.title as module_title
        FROM user_lesson_progress ulp
        JOIN lessons l ON ulp.lesson_id = l.id
        JOIN modules m ON l.module_id = m.id
        WHERE ulp.user_id = $1 AND m.course_id = $2 AND ulp.completed = true
        ORDER BY m.order_sequence, l.order_sequence
      `;

			const client = await this.pool.connect();
			const res = await client.query(sql, [userId, courseId]);
			client.release();
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get user lesson progress: ${error}`);
		}
	}

	// ========================
	// UTILITY METHODS
	// ========================

	/**
	 * Get all course categories (including unpublished courses)
	 */
	async getCategories() {
		try {
			const sql =
				'SELECT DISTINCT category FROM courses ORDER BY category';
			const client = await this.pool.connect();
			const res = await client.query(sql);
			client.release();
			return res.rows.map((row) => row.category);
		} catch (error) {
			throw new Error(`Could not get categories: ${error}`);
		}
	}

	/**
	 * Search courses by title or description (including unpublished courses)
	 */
	async searchCourses(searchTerm) {
		try {
			const sql = `
        SELECT * FROM courses 
        WHERE (title ILIKE $1 OR description ILIKE $1)
        ORDER BY title
      `;

			const client = await this.pool.connect();
			const res = await client.query(sql, [`%${searchTerm}%`]);
			client.release();
			return res.rows;
		} catch (error) {
			throw new Error(`Could not search courses: ${error}`);
		}
	}

	async updateCourseFeatures(courseId, featureIds) {
		try {
			const client = await this.pool.connect();

			// Delete existing course features
			await client.query(
				'DELETE FROM course_course_features WHERE course_id = $1',
				[courseId]
			);

			// Insert new course features
			if (featureIds && featureIds.length > 0) {
				const values = featureIds
					.map((featureId, index) => `($1, $${index + 2})`)
					.join(', ');

				const sql = `INSERT INTO course_course_features (course_id, feature_id) VALUES ${values}`;
				const params = [courseId, ...featureIds];

				await client.query(sql, params);
			}

			client.release();
		} catch (error) {
			throw new Error(`Could not update course features: ${error}`);
		}
	}
	/**
	 * Normalize order sequences to be sequential (1, 2, 3, 4...)
	 */
	async normalizeLessonOrder(moduleId) {
		try {
			const sql = `
            WITH ordered_lessons AS (
                SELECT id, ROW_NUMBER() OVER (ORDER BY order_sequence, id) as new_order
                FROM lessons 
                WHERE module_id = $1
            )
            UPDATE lessons 
            SET order_sequence = ol.new_order, updated_at = CURRENT_TIMESTAMP
            FROM ordered_lessons ol 
            WHERE lessons.id = ol.id
            RETURNING *
        `;

			const client = await this.pool.connect();
			const res = await client.query(sql, [moduleId]);
			client.release();
			return res.rows;
		} catch (error) {
			throw new Error(`Could not normalize lesson order: ${error}`);
		}
	}
}

/**
 * Validation schemas for course data
 */
function validateCourse(course) {
	const courseSchema = Joi.object({
		title: Joi.string().required(),
		category: Joi.string().required(),
		description: Joi.string().required(),
		thumbnail_url: Joi.string().uri().allow(''),
		instructor_name: Joi.string().required(),
		skill_level: Joi.string()
			.valid('Beginner', 'Intermediate', 'Advanced')
			.required(),
		language: Joi.string().default('English'),
		estimated_hours: Joi.number().positive().required(),
		regular_price: Joi.number().min(0).required(),
		prerequisites: Joi.string().allow(''),
		learning_objectives: Joi.string().required(),
		is_published: Joi.boolean().default(true),
		is_series: Joi.boolean().default(false),
		coming_soon: Joi.boolean().default(false),
		// "X% Y%": the part of the thumbnail kept in view when it is cropped
		thumbnail_focus: Joi.string().pattern(/^\d{1,3}% \d{1,3}%$/),
		features: Joi.array().items(Joi.number().integer().positive()).optional(),
	});

	return courseSchema.validate(course);
}

function validateModule(module) {
	const moduleSchema = Joi.object({
		course_id: Joi.number().integer().positive().required(),
		title: Joi.string().required(),
		description: Joi.string().allow(''),
		order_sequence: Joi.number().integer().positive().required(),
	});

	return moduleSchema.validate(module);
}

function validateLesson(lesson) {
	const lessonSchema = Joi.object({
		module_id: Joi.number().integer().positive().required(),
		title: Joi.string().required(),
		lesson_type: Joi.string().valid('video', 'article', 'quiz').required(),
		content_url: Joi.string().uri().allow('', null),
		content_text: Joi.string().allow('', null),
		duration_minutes: Joi.number().integer().min(0).default(0),
		order_sequence: Joi.number().integer().positive().required(),
		is_required: Joi.boolean().default(true),
	});

	return lessonSchema.validate(lesson);
}

module.exports = {
	CourseStore,
	validateCourse,
	validateModule,
	validateLesson,
};
