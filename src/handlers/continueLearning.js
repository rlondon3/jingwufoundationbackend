const { MembershipStore, lessonClosed } = require('../models/membership');
const { authenticationToken } = require('../middleware/auth');

/**
 * "Pick up where you left off" for the Series Pass card: the lessons and
 * ebooks a member last opened. POST /me/activity records an opening;
 * GET /me/continue says where to go next.
 */

const lessonsInOrder = async (pool, courseId) =>
	(
		await pool.query(
			`SELECT l.id, l.title, l.module_id, l.publish_at, l.created_at FROM lessons l JOIN modules m ON m.id = l.module_id
			 WHERE m.course_id = $1 ORDER BY m.order_sequence, m.id, l.order_sequence, l.id`,
			[courseId]
		)
	).rows;

/**
 * The lesson to open in a course: the one they last opened, or the next one
 * if they finished it; the first lesson if they haven't started. Lessons
 * closed to them (scheduled, a module not released yet, new since they left
 * this Series) are skipped.
 */
const nextLesson = async (pool, userId, courseId, lastLessonId) => {
	const gate = await new MembershipStore(pool).lessonGate(userId, courseId);
	const lessons = (await lessonsInOrder(pool, courseId)).filter((l) => !lessonClosed(gate, l));
	if (!lessons.length) return null;
	const at = lessons.findIndex((l) => l.id === lastLessonId);
	if (at < 0) return lessons[0];
	const done = await pool.query('SELECT 1 FROM user_lesson_progress WHERE user_id = $1 AND lesson_id = $2 AND completed', [
		userId,
		lastLessonId,
	]);
	return done.rowCount && lessons[at + 1] ? lessons[at + 1] : lessons[at];
};

const courseStop = async (pool, userId, row) => {
	const lesson = await nextLesson(pool, userId, row.course_id, row.lesson_id);
	const counts = (
		await pool.query(
			`SELECT COUNT(*)::int AS total,
			        COUNT(*) FILTER (WHERE p.completed)::int AS done
			 FROM lessons l JOIN modules m ON m.id = l.module_id
			 LEFT JOIN user_lesson_progress p ON p.lesson_id = l.id AND p.user_id = $1
			 WHERE m.course_id = $2`,
			[userId, row.course_id]
		)
	).rows[0];
	return {
		kind: row.is_series ? 'series' : 'course',
		course_id: row.course_id,
		title: row.title,
		lesson: lesson && { id: lesson.id, title: lesson.title },
		lessons_done: counts.done,
		lessons_total: counts.total,
		opened_at: row.opened_at || null,
	};
};

const continue_learning_route = (app) => {
	const pool = app.locals.pool;

	/** POST /me/activity { kind: 'lesson' | 'ebook', id }: they opened it */
	app.post('/me/activity', authenticationToken, async (req, res) => {
		try {
			const kind = req.body?.kind;
			const id = Number(req.body?.id);
			if (!['lesson', 'ebook'].includes(kind) || !Number.isInteger(id)) return res.status(400).json({ error: 'kind and id are required' });
			const exists =
				kind === 'lesson'
					? await pool.query('SELECT 1 FROM lessons WHERE id = $1', [id])
					: await pool.query("SELECT 1 FROM resources WHERE id = $1 AND type = 'manual'", [id]);
			if (!exists.rowCount) return res.status(404).json({ error: 'Not found' });
			await pool.query(
				`INSERT INTO member_activity (user_id, kind, ref_id, opened_at) VALUES ($1, $2, $3, NOW())
				 ON CONFLICT (user_id, kind, ref_id) DO UPDATE SET opened_at = NOW()`,
				[req.user.id, kind, id]
			);
			return res.status(204).end();
		} catch (err) {
			console.error('Activity record failed:', err.message);
			return res.status(500).json({ error: 'Could not save' });
		}
	});

	/**
	 * GET /me/continue -> { items: [...] } newest first, each
	 *   { kind: 'course' | 'series', course_id, title, lesson: {id,title}, lessons_done, lessons_total }
	 *   { kind: 'ebook', id, title }
	 * Monthly Pass: their chosen course and Series (even before they start them) and their last ebook.
	 * Otherwise: the last series, the last course and the last ebook they opened.
	 */
	app.get('/me/continue', authenticationToken, async (req, res) => {
		try {
			const userId = req.user.id;
			const plan = await new MembershipStore(pool).planWithAccess(userId);
			// Courses they can open, with the lesson they last opened in each
			const recent = (
				await pool.query(
					`SELECT DISTINCT ON (c.id) c.id AS course_id, c.title, c.is_series, a.ref_id AS lesson_id, a.opened_at
					 FROM member_activity a
					 JOIN lessons l ON l.id = a.ref_id
					 JOIN modules m ON m.id = l.module_id
					 JOIN courses c ON c.id = m.course_id
					 JOIN user_courses uc ON uc.course_id = c.id AND uc.user_id = a.user_id AND uc.is_active
					 WHERE a.user_id = $1 AND a.kind = 'lesson'
					 ORDER BY c.id, a.opened_at DESC`,
					[userId]
				)
			).rows.sort((a, b) => new Date(b.opened_at) - new Date(a.opened_at));
			const ebook = (
				await pool.query(
					`SELECT r.id, r.title, a.opened_at FROM member_activity a JOIN resources r ON r.id = a.ref_id
					 WHERE a.user_id = $1 AND a.kind = 'ebook' AND r.type = 'manual'
					 ORDER BY a.opened_at DESC LIMIT 1`,
					[userId]
				)
			).rows[0];

			const items = [];
			if (plan === 'monthly') {
				const choice = (
					await pool.query(
						`SELECT ch.course_id, c.title, c.is_series FROM membership_course_choices ch JOIN courses c ON c.id = ch.course_id
						 WHERE ch.user_id = $1 AND ch.is_current`,
						[userId]
					)
				).rows[0];
				if (choice) {
					const seen = recent.find((r) => r.course_id === choice.course_id);
					items.push(await courseStop(pool, userId, seen || { ...choice, lesson_id: null }));
				}
				// ...and the Series they picked
				const pick = (
					await pool.query(
						`SELECT p.course_id, c.title, c.is_series FROM membership_series_picks p JOIN courses c ON c.id = p.course_id
						 WHERE p.user_id = $1`,
						[userId]
					)
				).rows[0];
				if (pick) {
					const seen = recent.find((r) => r.course_id === pick.course_id);
					items.push(await courseStop(pool, userId, seen || { ...pick, lesson_id: null }));
				}
			} else {
				const series = recent.find((r) => r.is_series);
				const course = recent.find((r) => !r.is_series);
				for (const row of [series, course].filter(Boolean)) items.push(await courseStop(pool, userId, row));
			}
			if (ebook) items.push({ kind: 'ebook', id: ebook.id, title: ebook.title, opened_at: ebook.opened_at });
			// Most recent first (a chosen course not started yet stays first for monthly)
			items.sort((a, b) => (b.opened_at ? new Date(b.opened_at) : Infinity) - (a.opened_at ? new Date(a.opened_at) : Infinity));
			return res.json({ plan, items });
		} catch (err) {
			console.error('Continue failed:', err.message);
			return res.status(500).json({ error: 'Could not load where you left off' });
		}
	});
};

module.exports = { continue_learning_route };
