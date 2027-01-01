const crypto = require('crypto');
const Joi = require('joi');
const { parseYouTubeId, parseCloudinaryVideoUrl } = require('./media');
const { makePrivate, destroyPrivate, playUrl, linkHours, stillUrl } = require('../utilis/cloudinaryPrivate');
const { deleteOriginalIfUnused } = require('../utilis/cloudinaryOriginals');
const { withTransaction } = require('../utilis/db');

/**
 * Playlists: video series on the student dashboard.
 *
 * The first `free_count` videos of a playlist (by position) play for every
 * signed-in student. The rest are locked until the student invites a friend
 * who signs up through their link and confirms their email; then the
 * playlist unlocks for both of them.
 *
 * Uploaded videos are played from a private Cloudinary copy: students get
 * an expiring play link only for videos they may watch, and locked videos
 * are sent with no way to play them (see utilis/cloudinaryPrivate).
 */

class PlaylistError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.status = status;
	}
}

const STATUSES = ['draft', 'published'];

/**
 * A still for the thumbnail row: a signed frame from the private copy, or
 * YouTube's. A locked YouTube video's still comes through our server, since
 * YouTube's still address contains the video id.
 */
const thumbnailFor = (v, locked = false) => {
	if (v.source === 'cloudinary') return stillUrl(v.private_id, 640, v.thumb_offset);
	if (locked) return `/playlist-videos/${v.id}/still`; // a path on this API; the dashboard adds the API address
	return `https://i.ytimg.com/vi/${v.youtube_id}/hqdefault.jpg`;
};

const playlistSchema = Joi.object({
	title: Joi.string().trim().min(1).max(200),
	description: Joi.string().allow('', null).max(5000),
	free_count: Joi.number().integer().min(0).max(1000),
	status: Joi.string().valid(...STATUSES),
	// After the free videos: invite a friend to unlock (true), or a preview of the Series Pass (false)
	invites_enabled: Joi.boolean(),
});

const videoSchema = Joi.object({
	title: Joi.string().trim().min(1).max(255),
	description: Joi.string().allow('', null).max(5000),
	/* Seconds into the video the thumbnail is taken from */
	thumb_offset: Joi.number().min(0).max(36000),
	/* A link shown with the video, e.g. to its article */
	link_url: Joi.string().trim().uri({ scheme: ['http', 'https'] }).max(2000).allow('', null),
	link_label: Joi.string().trim().max(80).allow('', null),
	/* Hidden from students until this time (null: shown now) */
	publish_at: Joi.date().allow(null),
});

/** Frames the admin can pick a thumbnail from: the first seconds (title card), then through the video */
const stillChoices = (v) => {
	if (v.source !== 'cloudinary') return undefined;
	const len = Number(v.duration) || null;
	const times = [0, 1, 2, 3, 5];
	if (len) for (const f of [0.1, 0.25, 0.5, 0.75, 0.9]) times.push(Math.round(len * f));
	const unique = [...new Set(times.map(Number))].filter((t) => !len || t < len).sort((a, b) => a - b);
	return unique.map((at) => ({ at, url: stillUrl(v.private_id, 320, at) }));
};

/** A video as the admin page gets it */
/** A lesson's description (rich text) as the plain text a playlist video shows */
const plainText = (html) =>
	(html || '')
		.replace(/<\/(p|div|li|h[1-6])>|<br\s*\/?>/gi, '\n')
		.replace(/<[^>]+>/g, '')
		.replace(/&nbsp;/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/[ \t]+/g, ' ')
		.replace(/\n\s*\n+/g, '\n\n')
		.trim() || null;

const adminVideo = (v) => ({ ...v, thumbnail_url: thumbnailFor(v), still_choices: stillChoices(v) });

const check = (schema, data, requireKeys = []) => {
	const { error, value } = schema.validate(data, { stripUnknown: true });
	if (error) throw new PlaylistError(error.details[0].message);
	for (const k of requireKeys) {
		if (value[k] === undefined || value[k] === '') throw new PlaylistError(`${k} is required`);
	}
	return value;
};

/**
 * A video's source from a pasted YouTube link or a Cloudinary address.
 * Cloudinary videos get their private copy here: `uploaded` (a file uploaded
 * just for this playlist) is moved, anything else is copied.
 */
const videoSource = async ({ link, video_url, uploaded }) => {
	if (video_url) {
		const url = parseCloudinaryVideoUrl(video_url);
		if (!url) throw new PlaylistError('That is not a video uploaded to our Cloudinary account.');
		let copy;
		try {
			copy = await makePrivate(url, { move: !!uploaded });
		} catch (err) {
			console.error('Playlist private copy failed:', err.message);
			throw new PlaylistError(`Could not store a private copy of that video: ${err.message}`, 502);
		}
		return {
			source: 'cloudinary',
			youtube_id: null,
			video_url: url,
			private_id: copy.privateId,
			private_format: copy.format,
			duration: copy.duration,
		};
	}
	const id = parseYouTubeId(link);
	if (!id) throw new PlaylistError('Paste a YouTube link or upload a video.');
	return { source: 'youtube', youtube_id: id, video_url: null, private_id: null, private_format: null, duration: null };
};

/** Delete private copies, logging (not failing) if Cloudinary refuses */
const destroyCopies = async (ids) => {
	for (const id of ids.filter(Boolean)) {
		await destroyPrivate(id).catch((err) => console.error(`Could not delete private video ${id}:`, err.message));
	}
};

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

class PlaylistStore {
	constructor(pool) {
		this.pool = pool;
	}

	/* ─── Admin ─── */

	/** Every playlist with all its videos, for the admin page */
	async listAll() {
		await this.syncSeries();
		const playlists = (
			await this.pool.query(
				`SELECT p.*, c.title AS series_title,
				        (SELECT COUNT(*)::int FROM playlist_unlocks u WHERE u.playlist_id = p.id) AS unlock_count
				 FROM playlists p LEFT JOIN courses c ON c.id = p.course_id
				 ORDER BY p.created_at DESC`
			)
		).rows;
		const videos = (
			await this.pool.query('SELECT * FROM playlist_videos ORDER BY playlist_id, position, id')
		).rows;
		// Articles placed in the playlists (drafts too), each after a video or at the start
		const articles = (
			await this.pool.query(
				`SELECT id, title, slug, status, visibility, linked_playlist_id AS playlist_id,
				        playlist_after_video_id AS after_video_id
				 FROM blog_posts WHERE linked_playlist_id IS NOT NULL
				 ORDER BY COALESCE(published_at, created_at), id`
			)
		).rows;
		return playlists.map((p) => ({
			...p,
			videos: videos.filter((v) => v.playlist_id === p.id).map(adminVideo),
			articles: articles.filter((a) => a.playlist_id === p.id).map(({ playlist_id: _p, ...a }) => a),
		}));
	}

	/** Move an article in its playlist: after this video, or at the start (null) */
	async placeArticle(playlistId, articleId, afterVideoId) {
		if (afterVideoId != null) {
			if (!Number.isInteger(afterVideoId)) throw new PlaylistError('after_video_id must be a video id');
			const v = await this.pool.query('SELECT 1 FROM playlist_videos WHERE id = $1 AND playlist_id = $2', [
				afterVideoId,
				playlistId,
			]);
			if (!v.rowCount) throw new PlaylistError('That video is not in this playlist');
		}
		const res = await this.pool.query(
			'UPDATE blog_posts SET playlist_after_video_id = $3 WHERE id = $2 AND linked_playlist_id = $1',
			[playlistId, articleId, afterVideoId ?? null]
		);
		if (!res.rowCount) throw new PlaylistError('That article is not in this playlist', 404);
		await this.passArticles(playlistId);
	}

	/**
	 * An article placed after all the free videos (at least `free_count` videos
	 * come before it) is in the paid part of the playlist: Series Pass only.
	 */
	async articlePastFree(playlistId, afterVideoId) {
		const res = await this.pool.query(
			`SELECT p.free_count,
			        COALESCE((SELECT r.n FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY position, id) AS n
			                                   FROM playlist_videos WHERE playlist_id = p.id) r
			                  WHERE r.id = $2), 0) AS before
			 FROM playlists p WHERE p.id = $1`,
			[playlistId, afterVideoId ?? null]
		);
		const row = res.rows[0];
		return !!row && Number(row.before) >= row.free_count;
	}

	/** Make every article in the paid part of a playlist (all playlists with no id) Series Pass (after a move, reorder or fewer free videos) */
	async passArticles(playlistId = null) {
		await this.pool.query(
			`UPDATE blog_posts b SET visibility = 'series_pass'
			 FROM playlists p
			 WHERE ($1::int IS NULL OR p.id = $1) AND b.linked_playlist_id = p.id AND b.visibility <> 'series_pass'
			   AND COALESCE((SELECT r.n FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY position, id) AS n
			                                  FROM playlist_videos WHERE playlist_id = p.id) r
			                 WHERE r.id = b.playlist_after_video_id), 0) >= p.free_count`,
			[playlistId]
		);
	}

	/** Take an article out of the playlist (the article itself is kept) */
	async unlinkArticle(playlistId, articleId) {
		const res = await this.pool.query(
			`UPDATE blog_posts SET linked_playlist_id = NULL, playlist_after_video_id = NULL
			 WHERE id = $2 AND linked_playlist_id = $1`,
			[playlistId, articleId]
		);
		if (!res.rowCount) throw new PlaylistError('That article is not in this playlist', 404);
	}

	async createPlaylist(data) {
		const p = check(playlistSchema, data, ['title']);
		const res = await this.pool.query(
			`INSERT INTO playlists (title, description, free_count, status)
			 VALUES ($1, $2, COALESCE($3, 1), COALESCE($4, 'draft')) RETURNING *`,
			[p.title, p.description || null, p.free_count, p.status]
		);
		return { ...res.rows[0], unlock_count: 0, videos: [] };
	}

	async updatePlaylist(id, data) {
		const p = check(playlistSchema, data);
		const res = await this.pool.query(
			`UPDATE playlists SET
			   title = COALESCE($2, title),
			   description = CASE WHEN $3::boolean THEN $4 ELSE description END,
			   free_count = COALESCE($5, free_count),
			   status = COALESCE($6, status),
			   published_at = CASE WHEN $6 = 'published' THEN COALESCE(published_at, NOW()) ELSE published_at END,
			   invites_enabled = COALESCE($7, invites_enabled),
			   updated_at = NOW()
			 WHERE id = $1 RETURNING *`,
			[id, p.title, p.description !== undefined, p.description || null, p.free_count, p.status, p.invites_enabled ?? null]
		);
		if (!res.rows[0]) throw new PlaylistError('Playlist not found', 404);
		if (p.free_count !== undefined) await this.passArticles(id);
		return res.rows[0];
	}

	async deletePlaylist(id) {
		// A Series playlist's videos play the Series lessons' own copies: those stay
		const copies = (
			await this.pool.query('SELECT private_id FROM playlist_videos WHERE playlist_id = $1 AND lesson_id IS NULL', [id])
		).rows;
		const res = await this.pool.query('DELETE FROM playlists WHERE id = $1', [id]);
		if (!res.rowCount) throw new PlaylistError('Playlist not found', 404);
		await destroyCopies(copies.map((r) => r.private_id));
	}

	/** Add a video at the end of a playlist */
	async addVideo(playlistId, data) {
		const v = check(videoSchema, data, ['title']);
		const exists = await this.pool.query('SELECT 1 FROM playlists WHERE id = $1', [playlistId]);
		if (!exists.rowCount) throw new PlaylistError('Playlist not found', 404);
		await this.notASeriesPlaylist(playlistId);
		const src = await videoSource(data);
		const res = await this.pool.query(
			`INSERT INTO playlist_videos (playlist_id, title, description, source, youtube_id, video_url, private_id, private_format, duration, link_url, link_label, publish_at, position)
			 SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, COALESCE(MAX(position) + 1, 0)
			 FROM playlist_videos WHERE playlist_id = $1
			 RETURNING *`,
			[playlistId, v.title, v.description || null, src.source, src.youtube_id, src.video_url, src.private_id, src.private_format, src.duration, v.link_url || null, v.link_label || null, v.publish_at || null]
		).catch(async (err) => {
			await destroyCopies([src.private_id]);
			if (err.code === '23503') throw new PlaylistError('Playlist not found', 404);
			throw err;
		});
		await this.dropCopiedOriginal(src, data);
		return adminVideo(res.rows[0]);
	}

	/**
	 * Change anything about a video: title, description, thumbnail moment,
	 * the video itself (a new link, address or upload: `link` / `video_url`
	 * + `uploaded`, as when adding) and its playlist (`playlist_id`; it goes
	 * to the end of that playlist).
	 */
	async updateVideo(id, data) {
		const v = check(videoSchema, data);
		const cur = (await this.pool.query('SELECT * FROM playlist_videos WHERE id = $1', [id])).rows[0];
		if (!cur) throw new PlaylistError('Video not found', 404);
		await this.notFromSeries(id);

		const moveTo = data.playlist_id == null ? null : Number(data.playlist_id);
		if (moveTo != null) {
			if (!Number.isInteger(moveTo)) throw new PlaylistError('playlist_id must be a playlist id');
			const exists = await this.pool.query('SELECT 1 FROM playlists WHERE id = $1', [moveTo]);
			if (!exists.rowCount) throw new PlaylistError('Playlist not found', 404);
			await this.notASeriesPlaylist(moveTo);
			// Leaving its playlist: articles placed after it stay put there
			if (moveTo !== cur.playlist_id) await this.keepArticlesInPlace(id);
		}

		const replacing = !!(data.link || data.video_url);
		const src = replacing ? await videoSource(data) : null;
		const source = src ? src.source : cur.source;
		const duration = src ? src.duration : cur.duration;
		// A new video starts on its title card again, unless a moment was chosen too
		let thumb = v.thumb_offset ?? (src ? 2 : undefined);
		if (v.thumb_offset !== undefined) {
			if (source !== 'cloudinary') {
				if (src) thumb = undefined;
				else throw new PlaylistError("A YouTube video's thumbnail is set on YouTube.");
			} else if (duration != null && v.thumb_offset >= Number(duration)) {
				if (src) await destroyCopies([src.private_id]);
				throw new PlaylistError(`The video is only ${Math.floor(Number(duration))} seconds long.`);
			}
		}

		const res = await this.pool
			.query(
				`UPDATE playlist_videos SET
				   title = COALESCE($2, title),
				   description = CASE WHEN $3::boolean THEN $4 ELSE description END,
				   thumb_offset = COALESCE($5, thumb_offset),
				   source = CASE WHEN $6::boolean THEN $7 ELSE source END,
				   youtube_id = CASE WHEN $6::boolean THEN $8 ELSE youtube_id END,
				   video_url = CASE WHEN $6::boolean THEN $9 ELSE video_url END,
				   private_id = CASE WHEN $6::boolean THEN $10 ELSE private_id END,
				   private_format = CASE WHEN $6::boolean THEN $11 ELSE private_format END,
				   duration = CASE WHEN $6::boolean THEN $12 ELSE duration END,
				   position = CASE WHEN $13::int IS NULL OR $13::int = playlist_id THEN position
				                   ELSE (SELECT COALESCE(MAX(position) + 1, 0) FROM playlist_videos WHERE playlist_id = $13::int) END,
				   playlist_id = COALESCE($13::int, playlist_id),
				   link_url = CASE WHEN $14::boolean THEN $15 ELSE link_url END,
				   link_label = CASE WHEN $16::boolean THEN $17 ELSE link_label END,
				   publish_at = CASE WHEN $18::boolean THEN $19::timestamptz ELSE publish_at END,
				   updated_at = NOW()
				 WHERE id = $1 RETURNING *`,
				[
					id,
					v.title,
					v.description !== undefined,
					v.description || null,
					thumb,
					!!src,
					src?.source ?? null,
					src?.youtube_id ?? null,
					src?.video_url ?? null,
					src?.private_id ?? null,
					src?.private_format ?? null,
					src?.duration ?? null,
					moveTo,
					v.link_url !== undefined,
					v.link_url || null,
					v.link_label !== undefined,
					v.link_label || null,
					v.publish_at !== undefined,
					v.publish_at || null,
				]
			)
			.catch(async (err) => {
				if (src) await destroyCopies([src.private_id]);
				throw err;
			});
		if (!res.rows[0]) {
			if (src) await destroyCopies([src.private_id]);
			throw new PlaylistError('Video not found', 404);
		}
		// The old private copy goes once the new video is saved
		if (src && cur.private_id && cur.private_id !== src.private_id) await destroyCopies([cur.private_id]);
		await this.dropCopiedOriginal(src, data);
		return adminVideo(res.rows[0]);
	}

	/** A pasted Cloudinary address was copied (an upload was moved): its original goes unless used elsewhere */
	async dropCopiedOriginal(src, data) {
		if (src?.source === 'cloudinary' && !data.uploaded) await deleteOriginalIfUnused(this.pool, src.video_url);
	}

	/* ─── Series playlists: the Series is the source ─── */

	/** Refuse changing a video that comes from a Series lesson */
	async notFromSeries(videoId) {
		const r = await this.pool.query('SELECT lesson_id FROM playlist_videos WHERE id = $1', [videoId]);
		if (r.rows[0]?.lesson_id) {
			throw new PlaylistError("This video comes from the playlist's Series: change it in the Series (Courses).");
		}
	}

	/** Refuse adding or reordering videos by hand in a Series playlist */
	async notASeriesPlaylist(playlistId) {
		const r = await this.pool.query('SELECT course_id FROM playlists WHERE id = $1', [playlistId]);
		if (r.rows[0]?.course_id) {
			throw new PlaylistError("This playlist's videos come from its Series: add and arrange them in the Series (Courses).");
		}
	}

	/** Bring every Series playlist (or one) in step with its Series' video lessons */
	async syncSeries(playlistId = null) {
		const linked = (
			await this.pool.query(
				`SELECT id, course_id FROM playlists WHERE course_id IS NOT NULL ${playlistId ? 'AND id = $1' : ''}`,
				playlistId ? [playlistId] : []
			)
		).rows;
		for (const p of linked) {
			await this.syncOne(p.id, p.course_id).catch((err) =>
				console.error(`Series playlist ${p.id} sync failed:`, err.message)
			);
		}
	}

	/**
	 * The playlist becomes the Series' video lessons, in the Series' order. A
	 * lesson's uploaded video appears once its private copy is ready; the
	 * playlist plays that same copy (and never deletes it).
	 */
	async syncOne(playlistId, courseId) {
		const lessons = (
			await this.pool.query(
				`SELECT l.id, l.title, l.content_url, l.content_text, l.private_id, l.private_format, l.private_source, l.created_at, l.publish_at
				 FROM lessons l JOIN modules m ON m.id = l.module_id
				 WHERE m.course_id = $1 AND l.lesson_type = 'video' AND COALESCE(l.content_url, '') <> ''
				 ORDER BY m.order_sequence, m.id, l.order_sequence, l.id`,
				[courseId]
			)
		).rows;
		const rows = [];
		for (const l of lessons) {
			const yt = parseYouTubeId(l.content_url);
			if (yt) rows.push({ l, source: 'youtube', youtube_id: yt, video_url: null, private_id: null, private_format: null });
			else if (l.private_id && l.private_source === l.content_url)
				rows.push({ l, source: 'cloudinary', youtube_id: null, video_url: l.content_url, private_id: l.private_id, private_format: l.private_format });
		}
		const keep = rows.map((r) => r.l.id);
		const gone = (
			await this.pool.query(
				'SELECT id FROM playlist_videos WHERE playlist_id = $1 AND lesson_id IS NOT NULL AND NOT (lesson_id = ANY($2))',
				[playlistId, keep]
			)
		).rows;
		for (const g of gone) {
			await this.keepArticlesInPlace(g.id);
			await this.pool.query('DELETE FROM playlist_videos WHERE id = $1', [g.id]);
		}
		for (const [i, r] of rows.entries()) {
			await this.pool.query(
				`INSERT INTO playlist_videos (playlist_id, lesson_id, title, description, source, youtube_id, video_url,
				                              private_id, private_format, position, created_at, publish_at)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
				 ON CONFLICT (lesson_id) DO UPDATE SET
				   playlist_id = EXCLUDED.playlist_id, title = EXCLUDED.title, description = EXCLUDED.description,
				   source = EXCLUDED.source, youtube_id = EXCLUDED.youtube_id, video_url = EXCLUDED.video_url,
				   private_id = EXCLUDED.private_id, private_format = EXCLUDED.private_format,
				   position = EXCLUDED.position, publish_at = EXCLUDED.publish_at, updated_at = NOW()
				 WHERE (playlist_videos.playlist_id, playlist_videos.title, playlist_videos.description, playlist_videos.source,
				        playlist_videos.youtube_id, playlist_videos.video_url, playlist_videos.private_id,
				        playlist_videos.private_format, playlist_videos.position, playlist_videos.publish_at)
				   IS DISTINCT FROM
				       (EXCLUDED.playlist_id, EXCLUDED.title, EXCLUDED.description, EXCLUDED.source, EXCLUDED.youtube_id,
				        EXCLUDED.video_url, EXCLUDED.private_id, EXCLUDED.private_format, EXCLUDED.position, EXCLUDED.publish_at)`,
				[
					playlistId,
					r.l.id,
					r.l.title.slice(0, 255),
					plainText(r.l.content_text),
					r.source,
					r.youtube_id,
					r.video_url,
					r.private_id,
					r.private_format,
					i,
					r.l.created_at,
					r.l.publish_at,
				]
			);
		}
		await this.passArticles(playlistId); // lessons may have moved
	}

	/**
	 * "Start from a playlist": the playlist's videos become video lessons of the
	 * Series (in a new module named after the playlist, at the end), and from
	 * then on the playlist follows the Series. The playlist's videos are kept,
	 * each tied to its new lesson, so its featured video, article places and
	 * links carry over; uploaded videos keep the private copy they have.
	 */
	async toSeries(playlistId, courseId) {
		const made = await withTransaction(this.pool, async (client) => {
			const p = (await client.query('SELECT * FROM playlists WHERE id = $1 FOR UPDATE', [playlistId])).rows[0];
			if (!p) throw new PlaylistError('Playlist not found', 404);
			if (p.course_id) throw new PlaylistError('That playlist already belongs to a Series');
			const c = (await client.query('SELECT id, is_series FROM courses WHERE id = $1', [courseId])).rows[0];
			if (!c) throw new PlaylistError('Series not found', 404);
			if (!c.is_series) throw new PlaylistError('Only a Series can start from a playlist');
			const taken = await client.query('SELECT 1 FROM playlists WHERE course_id = $1', [courseId]);
			if (taken.rowCount) throw new PlaylistError('That Series already has a playlist');

			const mod = (
				await client.query(
					`INSERT INTO modules (course_id, title, description, order_sequence)
					 SELECT $1, $2, $3, COALESCE(MAX(order_sequence), 0) + 1 FROM modules WHERE course_id = $1
					 RETURNING id`,
					[courseId, p.title.slice(0, 255), p.description || null]
				)
			).rows[0];
			const videos = (
				await client.query('SELECT * FROM playlist_videos WHERE playlist_id = $1 ORDER BY position, id', [playlistId])
			).rows;
			for (const [i, v] of videos.entries()) {
				const url = v.source === 'youtube' ? `https://www.youtube.com/watch?v=${v.youtube_id}` : v.video_url;
				const lesson = (
					await client.query(
						`INSERT INTO lessons (module_id, title, lesson_type, content_url, content_text, duration_minutes,
						                      order_sequence, is_required, private_id, private_format, private_source, publish_at)
						 VALUES ($1, $2, 'video', $3, $4, $5, $6, TRUE, $7, $8, $9, $10) RETURNING id`,
						[
							mod.id,
							v.title,
							url,
							v.description || '',
							v.duration ? Math.max(1, Math.round(Number(v.duration) / 60)) : 0,
							i + 1,
							v.source === 'cloudinary' ? v.private_id : null,
							v.source === 'cloudinary' ? v.private_format : null,
							v.source === 'cloudinary' ? url : null,
							// The lesson keeps the date its video came out (a video scheduled for
							// later stays scheduled, now as its lesson)
							v.publish_at || v.created_at || null,
						]
					)
				).rows[0];
				await client.query('UPDATE playlist_videos SET lesson_id = $2 WHERE id = $1', [v.id, lesson.id]);
			}
			await client.query('UPDATE playlists SET course_id = $2, updated_at = NOW() WHERE id = $1', [playlistId, courseId]);
			return { module_id: mod.id, lessons: videos.length };
		});
		await this.syncOne(playlistId, courseId);
		return made;
	}

	/**
	 * "Turn into a Series" (a weekly playlist that has become a Series): a new
	 * Series, unpublished and marked "Now teaching", made from the playlist
	 * with toSeries. Its details (category, instructor, level, image) start as
	 * the latest Series'; the admin reviews them before publishing. A Series
	 * has no price of its own (it opens with the Series Pass).
	 */
	async makeSeries(playlistId) {
		const p = (await this.pool.query('SELECT id, title, description, course_id FROM playlists WHERE id = $1', [playlistId])).rows[0];
		if (!p) throw new PlaylistError('Playlist not found', 404);
		if (p.course_id) throw new PlaylistError('That playlist already belongs to a Series');
		const course = (
			await this.pool.query(
				`INSERT INTO courses (title, description, category, instructor_name, skill_level, language, estimated_hours,
				                      regular_price, thumbnail_url, is_series, is_published, is_current)
				 SELECT $1, $2, COALESCE(s.category, 'Martial Arts'), COALESCE(s.instructor_name, ''), COALESCE(s.skill_level, 'Beginner'),
				        COALESCE(s.language, 'English'), COALESCE(s.estimated_hours, 0), 0, s.thumbnail_url,
				        TRUE, FALSE, TRUE
				 FROM (SELECT 1) one
				 LEFT JOIN LATERAL (SELECT * FROM courses WHERE is_series ORDER BY created_at DESC, id DESC LIMIT 1) s ON TRUE
				 RETURNING id`,
				[p.title.slice(0, 255), p.description || p.title]
			)
		).rows[0];
		try {
			const made = await this.toSeries(playlistId, course.id);
			return { course_id: course.id, ...made };
		} catch (err) {
			await this.pool.query('DELETE FROM courses WHERE id = $1', [course.id]).catch(() => {});
			throw err;
		}
	}

	/**
	 * "Make a playlist" for a Series built in one go: a draft playlist that
	 * follows the Series (its video lessons, in order), its first video free.
	 */
	async makeForSeries(courseId) {
		const c = (await this.pool.query('SELECT id, title, description, is_series FROM courses WHERE id = $1', [courseId])).rows[0];
		if (!c) throw new PlaylistError('Series not found', 404);
		if (!c.is_series) throw new PlaylistError('Only a Series can have a playlist');
		let p;
		try {
			p = (
				await this.pool.query(
					`INSERT INTO playlists (title, description, free_count, status, course_id) VALUES ($1, $2, 1, 'draft', $3) RETURNING *`,
					[c.title.slice(0, 255), c.description ? plainText(c.description).slice(0, 2000) : null, courseId]
				)
			).rows[0];
		} catch (err) {
			if (err.code === '23505') throw new PlaylistError('That Series already has a playlist');
			throw err;
		}
		await this.syncOne(p.id, courseId);
		return p;
	}

	/**
	 * Articles placed after this video stay where they are in its playlist
	 * (after the video before it, or at the start) when it is deleted or moved
	 */
	async keepArticlesInPlace(videoId) {
		await this.pool.query(
			`UPDATE blog_posts SET playlist_after_video_id = (
			   SELECT pv.id FROM playlist_videos pv JOIN playlist_videos me ON me.id = $1
			   WHERE pv.playlist_id = me.playlist_id AND pv.id <> me.id
			     AND (pv.position, pv.id) < (me.position, me.id)
			   ORDER BY pv.position DESC, pv.id DESC LIMIT 1)
			 WHERE playlist_after_video_id = $1`,
			[videoId]
		);
	}

	async deleteVideo(id) {
		await this.notFromSeries(id);
		await this.keepArticlesInPlace(id);
		const res = await this.pool.query('DELETE FROM playlist_videos WHERE id = $1 RETURNING private_id', [id]);
		if (!res.rowCount) throw new PlaylistError('Video not found', 404);
		await destroyCopies([res.rows[0].private_id]);
	}

	/**
	 * Videos new to this student: in a published playlist, and uploaded (or
	 * their playlist published) since the student last opened the bell, or
	 * since they joined. Newest first.
	 */
	async newVideos(userId, limit = 5) {
		await this.syncSeries();
		const res = await this.pool.query(
			`WITH seen AS (
			   SELECT COALESCE(playlist_videos_seen_at, created_at::timestamptz, NOW()) AS at FROM users WHERE id = $1
			 ), fresh AS (
			   SELECT v.id, v.title, p.id AS playlist_id, p.title AS playlist_title,
			          GREATEST(COALESCE(v.publish_at, v.created_at), COALESCE(p.published_at, v.created_at)) AS uploaded_at
			   FROM playlist_videos v JOIN playlists p ON p.id = v.playlist_id, seen
			   WHERE p.status = 'published' AND (v.publish_at IS NULL OR v.publish_at <= NOW())
			     AND GREATEST(COALESCE(v.publish_at, v.created_at), COALESCE(p.published_at, v.created_at)) > seen.at
			 )
			 SELECT *, COUNT(*) OVER ()::int AS total FROM fresh ORDER BY uploaded_at DESC, id DESC LIMIT $2`,
			[userId, limit]
		);
		return { count: res.rows[0]?.total ?? 0, videos: res.rows.map(({ total, ...v }) => v) };
	}

	/** The student opened the bell: what's there now is no longer new */
	async markVideosSeen(userId) {
		await this.pool.query('UPDATE users SET playlist_videos_seen_at = NOW() WHERE id = $1', [userId]);
	}

	/** A locked YouTube video's still, for the proxy route (its id stays on the server) */
	async youtubeStillId(videoId) {
		const res = await this.pool.query(
			`SELECT v.youtube_id FROM playlist_videos v JOIN playlists p ON p.id = v.playlist_id
			 WHERE v.id = $1 AND v.source = 'youtube' AND p.status = 'published' AND (v.publish_at IS NULL OR v.publish_at <= NOW())`,
			[videoId]
		);
		return res.rows[0]?.youtube_id ?? null;
	}

	/** Put a playlist's videos in the given order (a list of video ids) */
	async reorder(playlistId, ids) {
		if (!Array.isArray(ids) || !ids.every(Number.isInteger)) {
			throw new PlaylistError('order must be a list of video ids');
		}
		await this.notASeriesPlaylist(playlistId);
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			const current = (
				await client.query('SELECT id FROM playlist_videos WHERE playlist_id = $1', [playlistId])
			).rows.map((r) => r.id);
			if (current.length !== ids.length || !ids.every((id) => current.includes(id))) {
				throw new PlaylistError('The order must list every video in the playlist once');
			}
			for (const [i, id] of ids.entries()) {
				await client.query('UPDATE playlist_videos SET position = $1 WHERE id = $2', [i, id]);
			}
			await client.query('COMMIT');
		} catch (err) {
			await client.query('ROLLBACK');
			throw err;
		} finally {
			client.release();
		}
		await this.passArticles(playlistId);
	}

	/** Make one video the featured one (or none, with null) */
	async setFeatured(videoId) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			await client.query('UPDATE playlist_videos SET is_featured = FALSE WHERE is_featured');
			if (videoId != null) {
				const res = await client.query('UPDATE playlist_videos SET is_featured = TRUE WHERE id = $1', [videoId]);
				if (!res.rowCount) throw new PlaylistError('Video not found', 404);
			}
			await client.query('COMMIT');
		} catch (err) {
			await client.query('ROLLBACK');
			throw err;
		} finally {
			client.release();
		}
	}

	/* ─── Students ─── */

	/**
	 * Published playlists as this student sees them: each video says whether
	 * it is locked, and locked ones carry no video address. Admins see
	 * everything unlocked. Also returns the featured video's id.
	 */
	/**
	 * pass: what the Series Pass unlocks, from MembershipStore.playlistAccess:
	 * { all } (yearly), or (monthly) every playlist that isn't a Series',
	 * the picked Series' playlist in full and, for a
	 * Series the member left, the videos released before they switched (kept:
	 * Series id -> time); null without a Pass.
	 * articlesOpen: Series Pass articles readable (a Pass, or the free period).
	 */
	async forStudent(userId, isAdmin = false, pass = null, articlesOpen = !!pass) {
		await this.syncSeries();
		const playlists = (
			await this.pool.query(
				`SELECT p.id, p.title, p.description, p.free_count, p.updated_at, p.invites_enabled,
				        (u.user_id IS NOT NULL
				         OR EXISTS (SELECT 1 FROM user_courses uc WHERE uc.user_id = $1 AND uc.course_id = c.id AND c.is_published
				                    AND uc.is_active AND NOT COALESCE(uc.granted_by_membership, false))) AS unlocked,
				        CASE WHEN c.is_published THEN c.id END AS series_id,
				        CASE WHEN c.is_published THEN c.title END AS series_title,
				        (c.is_published AND c.is_current) AS series_current
				 FROM playlists p
				 LEFT JOIN playlist_unlocks u ON u.playlist_id = p.id AND u.user_id = $1
				 LEFT JOIN courses c ON c.id = p.course_id
				 WHERE p.status = 'published'
				 ORDER BY p.created_at DESC`,
				[userId]
			)
		).rows;
		if (!playlists.length) return { playlists: [], featured_video_id: null };

		const allVideos = (
			await this.pool.query(
				`SELECT id, playlist_id, lesson_id, title, description, source, youtube_id, private_id, private_format, thumb_offset, is_featured, link_url, link_label,
				        COALESCE(publish_at, created_at) AS created_at, (publish_at IS NOT NULL AND publish_at > NOW()) AS scheduled,
				        (SELECT COALESCE(l.publish_at, l.created_at) FROM lessons l WHERE l.id = playlist_videos.lesson_id) AS lesson_released_at,
				        COALESCE(duration, (SELECT l.private_duration FROM lessons l WHERE l.id = playlist_videos.lesson_id)) AS length
				 FROM playlist_videos WHERE playlist_id = ANY($1) ORDER BY playlist_id, position, id`,
				[playlists.map((p) => p.id)]
			)
		).rows;
		// A video scheduled for later isn't shown yet; an article placed after
		// it shows after the video before it
		const videos = allVideos.filter((v) => !v.scheduled);
		const shownBefore = new Map();
		let last = { playlist: null, id: null };
		for (const v of allVideos) {
			if (v.playlist_id !== last.playlist) last = { playlist: v.playlist_id, id: null };
			if (v.scheduled) shownBefore.set(v.id, last.id);
			else last.id = v.id;
		}

		// Articles placed in these playlists (published ones), each after a video or at the start
		const articles = (
			await this.pool.query(
				`SELECT id, title, slug, excerpt, visibility, banner_image, banner_focus, linked_playlist_id AS playlist_id,
				        playlist_after_video_id AS after_video_id
				 FROM blog_posts
				 WHERE status = 'published' AND linked_playlist_id = ANY($1)
				 ORDER BY COALESCE(published_at, created_at), id`,
				[playlists.map((p) => p.id)]
			)
		).rows;

		// Guided feedback that blocks progress, pending in a Series: its videos
		// past the free ones wait for it, except lessons already done
		const feedback = new Map();
		if (!isAdmin && userId) {
			const { GuidedFeedbackStore } = require('./guidedFeedback');
			const fbStore = new GuidedFeedbackStore(this.pool);
			for (const id of new Set(playlists.map((p) => p.series_id).filter(Boolean))) {
				if (await fbStore.pendingBlocking(userId, id)) feedback.set(id, await fbStore.completedLessonIds(userId, id));
			}
		}

		let featured = null;
		const result = playlists.map((p) => {
			// Any Pass opens a playlist that isn't (yet) a published Series; a Series' playlist follows the monthly pick
			const unlocked =
				isAdmin || !!pass?.all || (!!pass && !p.series_id) || (!!pass?.series && p.series_id === pass.series) || p.unlocked;
			// A Series they switched away from: what came out before the switch stays open
			const keptUntil = !unlocked && p.series_id ? pass?.kept?.get(p.series_id) : null;
			const list = videos
				.filter((v) => v.playlist_id === p.id)
				.map((v, i) => {
					const kept = !!keptUntil && new Date(v.lesson_released_at || v.created_at) <= keptUntil;
					const waiting = feedback.get(p.series_id);
					const feedbackRequired = !!waiting && i >= p.free_count && !(v.lesson_id && waiting.has(v.lesson_id));
					const locked = (!unlocked && !kept && i >= p.free_count) || feedbackRequired;
					if (v.is_featured) featured = v.id;
					return {
						id: v.id,
						playlist_id: v.playlist_id,
						title: v.title,
						description: v.description,
						link_url: v.link_url,
						link_label: v.link_label,
						source: v.source,
						youtube_id: locked ? null : v.youtube_id,
						play_url: !locked && v.source === 'cloudinary' ? playUrl(v.private_id, v.private_format, linkHours(v.length)) : null,
						poster_url: !locked && v.source === 'cloudinary' ? stillUrl(v.private_id, 1280, v.thumb_offset) : null,
						thumbnail_url: thumbnailFor(v, locked),
						locked,
						...(feedbackRequired && { feedback_required: true }),
						created_at: v.created_at,
					};
				});
			return {
				id: p.id,
				title: p.title,
				description: p.description,
				free_count: p.free_count,
				unlocked,
				locked_count: list.filter((v) => v.locked).length,
				// After the free videos: invite a friend (true), or a preview of the Series Pass (false)
				invites: !!p.invites_enabled,
				series: p.series_id ? { id: p.series_id, title: p.series_title, is_current: !!p.series_current } : null,
				videos: list,
				articles: articles
					.filter((a) => a.playlist_id === p.id)
					.map(({ playlist_id: _p, ...a }) => ({
						...a,
						after_video_id: shownBefore.has(a.after_video_id) ? shownBefore.get(a.after_video_id) : a.after_video_id,
						locked: a.visibility === 'series_pass' && !(isAdmin || articlesOpen) })),
			};
		});
		return { playlists: result, featured_video_id: featured };
	}

	/** This student's invite code for a playlist, made the first time they ask */
	async inviteFor(playlistId, userId) {
		const p = await this.pool.query(
			`SELECT id, invites_enabled FROM playlists WHERE id = $1 AND status = 'published'`,
			[playlistId]
		);
		if (!p.rows[0]) throw new PlaylistError('Playlist not found', 404);
		if (!p.rows[0].invites_enabled) throw new PlaylistError('This playlist opens with the Series Pass, not by invitation.');
		const existing = await this.pool.query(
			'SELECT code FROM playlist_invites WHERE playlist_id = $1 AND inviter_id = $2',
			[playlistId, userId]
		);
		if (existing.rows[0]) return existing.rows[0].code;
		const code = crypto.randomBytes(9).toString('base64url');
		const res = await this.pool.query(
			`INSERT INTO playlist_invites (playlist_id, inviter_id, code) VALUES ($1, $2, $3)
			 ON CONFLICT (playlist_id, inviter_id) DO UPDATE SET code = playlist_invites.code
			 RETURNING code`,
			[playlistId, userId, code]
		);
		return res.rows[0].code;
	}

	/** What the sign-up page shows for an invite link: the playlist and who sent it */
	async inviteInfo(code) {
		const res = await this.pool.query(
			`SELECT p.title AS playlist_title, split_part(u.name, ' ', 1) AS inviter_first_name
			 FROM playlist_invites i
			 JOIN playlists p ON p.id = i.playlist_id AND p.status = 'published'
			 JOIN users u ON u.id = i.inviter_id
			 WHERE i.code = $1`,
			[String(code || '')]
		);
		return res.rows[0] || null;
	}

	/**
	 * A new account was created through an invite link: remember it, so the
	 * playlist unlocks when they confirm their email. Returns true if the
	 * code was valid.
	 */
	async recordSignup(code, inviteeId) {
		const res = await this.pool.query(
			`INSERT INTO playlist_invite_signups (invite_id, invitee_id)
			 SELECT i.id, $2 FROM playlist_invites i WHERE i.code = $1 AND i.inviter_id <> $2
			 ON CONFLICT (invitee_id) DO NOTHING
			 RETURNING id`,
			[String(code || ''), inviteeId]
		);
		return res.rowCount > 0;
	}

	/**
	 * The invited friend confirmed their email: unlock the playlist for them
	 * and for the friend who invited them. Returns the inviter and playlist,
	 * or null if they weren't invited (or it was already accepted).
	 */
	async acceptInvite(inviteeId) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			const res = await client.query(
				`UPDATE playlist_invite_signups s SET accepted_at = NOW()
				 FROM playlist_invites i
				 WHERE s.invite_id = i.id AND s.invitee_id = $1 AND s.accepted_at IS NULL
				 RETURNING i.playlist_id, i.inviter_id`,
				[inviteeId]
			);
			const row = res.rows[0];
			if (row) {
				await client.query(
					`INSERT INTO playlist_unlocks (user_id, playlist_id) VALUES ($1, $3), ($2, $3)
					 ON CONFLICT DO NOTHING`,
					[row.inviter_id, inviteeId, row.playlist_id]
				);
			}
			await client.query('COMMIT');
			return row || null;
		} catch (err) {
			await client.query('ROLLBACK');
			throw err;
		} finally {
			client.release();
		}
	}

	/** Whether this student has invited a friend who hasn't confirmed yet, per playlist */
	async pendingInvites(userId) {
		const res = await this.pool.query(
			`SELECT i.playlist_id, COUNT(*)::int AS pending
			 FROM playlist_invites i JOIN playlist_invite_signups s ON s.invite_id = i.id
			 WHERE i.inviter_id = $1 AND s.accepted_at IS NULL
			 GROUP BY i.playlist_id`,
			[userId]
		);
		return Object.fromEntries(res.rows.map((r) => [r.playlist_id, r.pending]));
	}

	/* ─── Email confirmation ─── */

	/** A new one-time confirmation token (valid 7 days); returns the raw token */
	async createEmailToken(userId) {
		const token = crypto.randomBytes(32).toString('base64url');
		await this.pool.query(
			`INSERT INTO email_verification_tokens (user_id, token_hash, expires_at)
			 VALUES ($1, $2, NOW() + INTERVAL '7 days')`,
			[userId, sha256(token)]
		);
		return token;
	}

	/** Use a confirmation token: marks the email confirmed. Returns the user id or null */
	async useEmailToken(token) {
		const res = await this.pool.query(
			`UPDATE email_verification_tokens SET used_at = NOW()
			 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
			 RETURNING user_id`,
			[sha256(String(token || ''))]
		);
		const userId = res.rows[0]?.user_id;
		if (!userId) return null;
		await this.pool.query(
			'UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW()) WHERE id = $1',
			[userId]
		);
		return userId;
	}
}

module.exports = { PlaylistStore, PlaylistError, thumbnailFor };
