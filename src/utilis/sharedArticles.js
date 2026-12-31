// utilis/sharedArticles.js

/**
 * Course articles shared with Series Pass members.
 *
 * An article (blog_posts) can be made from one of a course's article
 * lessons (blog_posts.source_lesson_id). The lesson is the source of its
 * text: the article's content is the lesson's, updated whenever the lesson
 * is saved. The article adds what a lesson doesn't have (banner, excerpt,
 * tags...) and is always a Series Pass article. At most two per course,
 * drafts included. Deleting the lesson keeps the article with its last
 * text, as an ordinary article.
 */

const SHARED_PER_COURSE = 2;

class SharedArticleError extends Error {}

const escapeHtml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A lesson's text as article HTML: HTML as is, older plain text as paragraphs */
const lessonArticleHtml = (text) => {
	const value = String(text || '');
	if (/<[a-z][\s\S]*>/i.test(value)) return value;
	return value
		.replace(/\r\n/g, '\n')
		.split(/\n\s*\n/)
		.map((p) => p.trim())
		.filter(Boolean)
		.map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
		.join('');
};

const LESSON_SQL = `
	SELECT l.id, l.title, l.lesson_type, l.content_text, m.course_id, c.title AS course_title, c.is_series,
	       (l.publish_at IS NOT NULL AND l.publish_at > NOW()) AS scheduled
	FROM lessons l JOIN modules m ON m.id = l.module_id JOIN courses c ON c.id = m.course_id
	WHERE l.id = $1`;

/**
 * The lesson an article is made from, checked: an article lesson of a
 * course (not a Series), not shared by another article, and its course
 * not already at its two. `postId` is the article being saved (null when new).
 */
const sourceLesson = async (db, lessonId, postId) => {
	const lesson = (await db.query(LESSON_SQL, [lessonId])).rows[0];
	if (!lesson) throw new SharedArticleError('That lesson no longer exists');
	if (lesson.lesson_type !== 'article') throw new SharedArticleError('Only an article lesson can be shared');
	if (lesson.is_series) throw new SharedArticleError("Only a regular course's lessons can be shared, not a Series'");
	if (lesson.scheduled) throw new SharedArticleError("That lesson isn't open to students yet. Share it once it opens");
	if (!lessonArticleHtml(lesson.content_text).trim()) throw new SharedArticleError('That lesson has no text yet');
	const shared = (
		await db.query(
			`SELECT bp.id, bp.source_lesson_id FROM blog_posts bp
			 JOIN lessons l ON l.id = bp.source_lesson_id JOIN modules m ON m.id = l.module_id
			 WHERE m.course_id = $1 AND bp.id IS DISTINCT FROM $2`,
			[lesson.course_id, postId ?? null]
		)
	).rows;
	if (shared.some((r) => r.source_lesson_id === lesson.id)) {
		throw new SharedArticleError('That lesson is already shared as another article');
	}
	if (shared.length >= SHARED_PER_COURSE) {
		throw new SharedArticleError(
			`Two articles from "${lesson.course_title}" are already shared (drafts count). Unshare one of them first.`
		);
	}
	return lesson;
};

/** After a lesson is saved: its article gets the new text, or is unlinked if it's no longer an article lesson */
const syncSharedArticle = async (db, lessonId) => {
	const lesson = (await db.query(LESSON_SQL, [lessonId])).rows[0];
	if (!lesson) return;
	if (lesson.lesson_type !== 'article') {
		await db.query('UPDATE blog_posts SET source_lesson_id = NULL WHERE source_lesson_id = $1', [lessonId]);
		return;
	}
	// A lesson scheduled for later keeps its article's text until it opens (syncOpenedArticles)
	if (lesson.scheduled) return;
	const html = lessonArticleHtml(lesson.content_text);
	if (!html.trim()) return; // an emptied lesson doesn't empty the article
	await db.query(
		`UPDATE blog_posts SET content = $2, updated_at = CURRENT_TIMESTAMP
		 WHERE source_lesson_id = $1 AND content IS DISTINCT FROM $2`,
		[lessonId, html]
	);
};

/** Articles whose lesson has opened since its last save get the lesson's text (hourly sweep) */
const syncOpenedArticles = async (db) => {
	const due = await db.query(
		`SELECT bp.source_lesson_id FROM blog_posts bp JOIN lessons l ON l.id = bp.source_lesson_id
		 WHERE l.publish_at IS NOT NULL AND l.publish_at <= NOW() AND l.publish_at > bp.updated_at`
	);
	for (const r of due.rows) await syncSharedArticle(db, r.source_lesson_id);
};

/** For the article editor: every course's article lessons, and which are taken */
const lessonOptions = async (db) =>
	(
		await db.query(
			`SELECT l.id, l.title, m.course_id, c.title AS course_title, c.is_published AS course_published,
			        bp.id AS shared_post_id, bp.title AS shared_post_title,
			        COUNT(bp.id) OVER (PARTITION BY m.course_id)::int AS shared_in_course
			 FROM lessons l
			 JOIN modules m ON m.id = l.module_id JOIN courses c ON c.id = m.course_id
			 LEFT JOIN blog_posts bp ON bp.source_lesson_id = l.id
			 WHERE l.lesson_type = 'article' AND NOT c.is_series
			 ORDER BY c.title, m.order_sequence, l.order_sequence, l.id`
		)
	).rows;

module.exports = {
	syncOpenedArticles,
	SHARED_PER_COURSE,
	SharedArticleError,
	lessonArticleHtml,
	sourceLesson,
	syncSharedArticle,
	lessonOptions,
};
