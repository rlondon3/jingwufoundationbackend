const { parsePublicVideo, destroyPublic } = require('./cloudinaryPrivate');

/**
 * Public originals of videos that now play from a private copy.
 *
 * Lessons and playlists play a private (authenticated) copy of a Cloudinary
 * video; the public upload it was copied from is then stored twice for
 * nothing. Once a copy is saved, the original is deleted, unless something
 * else on the site still uses it (an article, a course preview, a resource,
 * a lesson whose copy isn't ready...). Every text column in the database is
 * checked, so a new place that uses videos is respected without changes here.
 *
 * Rows that only keep the original's address as the label of a ready private
 * copy don't count as uses: a lesson whose copy was made from it, and a
 * playlist video with its copy.
 *
 * Only the live site deletes: a local copy of the site uses the same
 * Cloudinary account with a different database, so it can't tell whether
 * the live site still uses a video (DELETE_CLOUDINARY_ORIGINALS=1 overrides,
 * for tests).
 */
const deletesOriginals = () =>
	!!process.env.RAILWAY_ENVIRONMENT_NAME || process.env.DELETE_CLOUDINARY_ORIGINALS === '1';

/** Where the address only labels a ready private copy */
const LABEL_ONLY = {
	'lessons.content_url': 'private_id IS NOT NULL AND private_source = content_url',
	'lessons.private_source': 'private_id IS NOT NULL AND private_source = content_url',
	'playlist_videos.video_url': 'private_id IS NOT NULL',
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Places (table.column#id) that still use this public video, other than as a copy's label */
const usesOf = async (pool, publicId) => {
	// The id as a whole name: not the start of a longer one, such as its private copy "<id>_1a2b3c4d"
	const pattern = `${escapeRegex(publicId)}($|[^A-Za-z0-9_-])`;
	const cols = (
		await pool.query(
			`SELECT c.table_name AS t, c.column_name AS col,
			        EXISTS (SELECT 1 FROM information_schema.columns k
			                WHERE k.table_schema = 'public' AND k.table_name = c.table_name AND k.column_name = 'id') AS has_id
			 FROM information_schema.columns c JOIN information_schema.tables tb
			   ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
			 WHERE c.table_schema = 'public' AND c.data_type IN ('text', 'character varying', 'json', 'jsonb')
			   AND c.column_name <> 'private_id'`
		)
	).rows;
	const uses = [];
	for (const { t, col, has_id } of cols) {
		const skip = LABEL_ONLY[`${t}.${col}`];
		const rows = (
			await pool.query(
				`SELECT ${has_id ? 'id' : 'NULL'} AS id FROM "${t}"
				 WHERE "${col}"::text ~ $1 ${skip ? `AND NOT (${skip})` : ''} LIMIT 5`,
				[pattern]
			)
		).rows;
		for (const r of rows) uses.push(`${t}.${col}${r.id != null ? `#${r.id}` : ''}`);
	}
	return uses;
};

/**
 * Delete a video's public original if nothing uses it any more. Never throws:
 * keeping an original only costs storage. Returns what happened.
 */
const deleteOriginalIfUnused = async (pool, publicUrl) => {
	if (!deletesOriginals()) return { deleted: false, skipped: 'not the live site' };
	try {
		const { publicId } = parsePublicVideo(publicUrl);
		const uses = await usesOf(pool, publicId);
		if (uses.length) {
			console.log(`Keeping the original ${publicId}: still used by ${uses.join(', ')}`);
			return { deleted: false, publicId, uses };
		}
		const { result } = await destroyPublic(publicId);
		console.log(`Original ${publicId}: ${result === 'ok' ? 'deleted, it plays from its private copy' : result}`);
		return { deleted: result === 'ok', publicId, uses, result };
	} catch (err) {
		console.error(`Could not delete the original of ${publicUrl}:`, err.message);
		return { deleted: false, error: err.message };
	}
};

module.exports = { deleteOriginalIfUnused, usesOf };
