const { parseCloudinaryVideoUrl } = require('../models/media');
const { makePrivate, destroyPrivate, playUrl, linkHours } = require('./cloudinaryPrivate');
const { deleteOriginalIfUnused } = require('./cloudinaryOriginals');

/**
 * Private copies of lesson videos.
 *
 * A lesson whose video is on our Cloudinary account gets a private
 * (authenticated) copy; students are sent an expiring play link to it,
 * never the video's address. Copies are made in the background after a
 * lesson is saved (large videos take a while) and by a sweep that catches
 * anything missed, including lessons from before this existed. Until a
 * lesson's copy is ready, students get its address as before.
 *
 * Admins always get the real address: the lesson editor saves it back.
 */

const FOLDER = 'lessons/private';
const working = new Set();

/** Lessons whose copy is missing, out of date, or no longer needed */
const STALE_SQL = `
	SELECT id FROM lessons
	WHERE (lesson_type = 'video' AND content_url LIKE 'https://res.cloudinary.com/%'
	       AND private_source IS DISTINCT FROM content_url)
	   OR (private_id IS NOT NULL AND (lesson_type <> 'video' OR content_url IS NULL
	       OR content_url NOT LIKE 'https://res.cloudinary.com/%'))`;

const destroyQuietly = (ids) =>
	Promise.all(
		ids
			.filter(Boolean)
			.map((id) => destroyPrivate(id).catch((err) => console.error(`Could not delete private lesson video ${id}:`, err.message)))
	);

/** Bring one lesson's private copy in line with its video */
const prepareLessonVideo = async (pool, lessonId) => {
	if (working.has(lessonId)) return;
	working.add(lessonId);
	try {
		const lesson = (await pool.query('SELECT * FROM lessons WHERE id = $1', [lessonId])).rows[0];
		if (!lesson) return;
		const source = lesson.lesson_type === 'video' ? parseCloudinaryVideoUrl(lesson.content_url) : null;

		if (!source) {
			// Not a Cloudinary video (any more): drop the old copy
			if (lesson.private_id) {
				await pool.query(
					'UPDATE lessons SET private_id = NULL, private_format = NULL, private_source = NULL WHERE id = $1 AND private_id = $2',
					[lesson.id, lesson.private_id]
				);
				await destroyQuietly([lesson.private_id]);
			}
			return;
		}
		if (lesson.private_source === lesson.content_url && lesson.private_id) return;

		const copy = await makePrivate(source, { move: false, folder: FOLDER });
		// Only if the video wasn't changed again while copying
		const saved = await pool.query(
			`UPDATE lessons SET private_id = $2, private_format = $3, private_source = content_url, private_duration = $5
			 WHERE id = $1 AND content_url = $4`,
			[lesson.id, copy.privateId, copy.format, lesson.content_url, copy.duration]
		);
		await destroyQuietly(saved.rowCount ? [lesson.private_id] : [copy.privateId]);
		// Students play the copy now: the public upload isn't needed unless used elsewhere
		if (saved.rowCount) await deleteOriginalIfUnused(pool, source);
	} catch (err) {
		console.error(`Private copy of lesson ${lessonId}'s video failed:`, err.message);
	} finally {
		working.delete(lessonId);
	}
};

/** Every lesson that needs a copy made or removed, one at a time */
const prepareAllLessonVideos = async (pool) => {
	const ids = (await pool.query(STALE_SQL)).rows.map((r) => r.id);
	for (const id of ids) await prepareLessonVideo(pool, id);
	return ids.length;
};

/** Start a lesson's copy without making the request wait */
const prepareLessonVideoLater = (pool, lessonId) => {
	if (lessonId) setImmediate(() => prepareLessonVideo(pool, lessonId));
};

/**
 * Swap lesson video addresses for expiring play links (students only).
 * `lessons` are lesson objects with id and content_url; returns new objects.
 */
const withPlayLinks = async (pool, lessons) => {
	const ids = (lessons || []).filter((l) => l?.id && l.content_url).map((l) => l.id);
	if (!ids.length) return lessons;
	const rows = (
		await pool.query(
			`SELECT id, private_id, private_format, private_duration FROM lessons
			 WHERE id = ANY($1) AND private_id IS NOT NULL AND private_source = content_url`,
			[ids]
		)
	).rows;
	const links = new Map(rows.map((r) => [r.id, playUrl(r.private_id, r.private_format, linkHours(r.private_duration))]));
	return lessons.map((l) => (l && links.has(l.id) ? { ...l, content_url: links.get(l.id) } : l));
};

/** Private copies belonging to lessons about to be deleted (pass one of the ids) */
const copiesFor = async (pool, { courseId, moduleId, lessonId }) => {
	const res = await pool.query(
		`SELECT l.private_id FROM lessons l JOIN modules m ON m.id = l.module_id
		 WHERE l.private_id IS NOT NULL AND (m.course_id = $1 OR m.id = $2 OR l.id = $3)`,
		[courseId ?? null, moduleId ?? null, lessonId ?? null]
	);
	return res.rows.map((r) => r.private_id);
};

module.exports = {
	prepareLessonVideo,
	prepareLessonVideoLater,
	prepareAllLessonVideos,
	withPlayLinks,
	copiesFor,
	destroyQuietly,
};
