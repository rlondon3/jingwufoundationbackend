// utilis/scheduledPublishing.js
const { startNewsletter } = require('../handlers/newsletter');

/**
 * Things set to go out at a chosen time, checked every minute (and shortly
 * after start, so a time that passed while the server was down still goes):
 *
 * - articles (blog_posts.scheduled_at): a draft is published
 * - news (news.scheduled_at): a draft is published, and emailed as a
 *   newsletter when news.scheduled_email is set
 *
 * Playlist videos need nothing here: one with a publish_at in the future is
 * simply not shown to students until then.
 */

const publishDueArticles = async (pool) => {
	const res = await pool.query(
		`UPDATE blog_posts SET status = 'published', published_at = COALESCE(published_at, scheduled_at),
		        scheduled_at = NULL, updated_at = CURRENT_TIMESTAMP
		 WHERE status = 'draft' AND scheduled_at <= NOW()
		 RETURNING id, title`
	);
	for (const p of res.rows) console.log(`Published on schedule: article ${p.id} "${p.title}"`);
	return res.rows;
};

const publishDueNews = async (pool) => {
	const published = await pool.query(
		`UPDATE news SET status = 'published', publish_at = NOW()
		 WHERE status = 'draft' AND scheduled_at <= NOW()
		 RETURNING id, title`
	);
	for (const n of published.rows) console.log(`Published on schedule: news ${n.id} "${n.title}"`);

	// Publish-only schedules are done
	await pool.query('UPDATE news SET scheduled_at = NULL WHERE scheduled_at <= NOW() AND NOT scheduled_email');

	const due = await pool.query(
		`SELECT id, title FROM news
		 WHERE scheduled_at <= NOW() AND scheduled_email AND status = 'published' AND newsletter_sent_at IS NULL`
	);
	for (const n of due.rows) {
		try {
			const { recipient_count } = await startNewsletter(pool, n.id);
			console.log(`Newsletter on schedule: news ${n.id} "${n.title}" to ${recipient_count} subscribers`);
		} catch (err) {
			// Not retried every minute: the admin sees it wasn't sent and can send it by hand
			console.error(`Scheduled newsletter ${n.id} "${n.title}" not sent:`, err.message);
			await pool.query('UPDATE news SET scheduled_at = NULL, scheduled_email = FALSE WHERE id = $1', [n.id]);
		}
	}
	// Already sent, or unpublished again before its time: nothing left to do
	await pool.query(
		`UPDATE news SET scheduled_at = NULL, scheduled_email = FALSE
		 WHERE scheduled_at <= NOW() AND (newsletter_sent_at IS NOT NULL OR status <> 'published')`
	);
	return published.rows;
};

const runScheduled = async (pool) => {
	await publishDueArticles(pool).catch((err) => console.error('Scheduled articles failed:', err.message));
	await publishDueNews(pool).catch((err) => console.error('Scheduled news failed:', err.message));
};

const startScheduledPublishing = (pool) => {
	if (process.env.NODE_ENV === 'test') return;
	const run = () => runScheduled(pool);
	setTimeout(run, 25 * 1000).unref();
	setInterval(run, 60 * 1000).unref();
};

module.exports = { startScheduledPublishing, runScheduled, publishDueArticles, publishDueNews };
