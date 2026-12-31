const { webCopy, privateVideoInfo, destroyPrivate } = require('./cloudinaryPrivate');

/**
 * Converts private lesson and playlist videos that aren't web-ready yet (see
 * webCopy), one at a time, and points the lessons and playlist videos that
 * play them at the converted copy. Then the large copy is deleted, once the
 * converted one is checked (it exists and runs as long) and nothing plays the
 * large one any more: each video is stored once.
 */

/** The converted copy is on Cloudinary and as long as the original (within 2 s) */
const checked = async (original, copy) => {
	const info = await privateVideoInfo(copy.privateId);
	if (!info || !(info.duration > 0)) return false;
	return !(original?.duration > 0) || Math.abs(info.duration - original.duration) <= 2;
};
let running = false;
// Copies that failed their check: not retried until the server restarts (each try converts and uploads again)
const failed = new Set();

const PENDING_SQL = `
	SELECT private_id FROM lessons WHERE private_id IS NOT NULL AND private_id NOT LIKE '%\\_web'
	UNION
	SELECT private_id FROM playlist_videos WHERE private_id IS NOT NULL AND private_id NOT LIKE '%\\_web'`;

const makeVideosWebReady = async (pool) => {
	if (running) return 0;
	running = true;
	let done = 0;
	try {
		const ids = (await pool.query(PENDING_SQL)).rows.map((r) => r.private_id).filter((id) => !failed.has(id));
		for (const id of ids) {
			try {
				const original = await privateVideoInfo(id);
				if (!original) {
					console.error(`Web-ready copy of ${id} skipped: it is not on Cloudinary`);
					continue;
				}
				const copy = await webCopy(id);
				if (!copy) continue;
				if (!(await checked(original, copy))) {
					failed.add(id);
					console.error(`Web-ready copy of ${id} failed its check; the large copy is kept and still plays`);
					continue;
				}
				// Only rows still playing that copy (a lesson's video may have changed meanwhile)
				await pool.query(
					'UPDATE lessons SET private_id = $2, private_format = $3, private_duration = COALESCE($4, private_duration) WHERE private_id = $1',
					[id, copy.privateId, copy.format, copy.duration]
				);
				await pool.query(
					'UPDATE playlist_videos SET private_id = $2, private_format = $3, duration = COALESCE(duration, $4) WHERE private_id = $1',
					[id, copy.privateId, copy.format, copy.duration]
				);
				done += 1;
				// Nothing plays the large copy now (rows changed meanwhile keep it): delete it
				const still = await pool.query(
					`SELECT 1 FROM lessons WHERE private_id = $1 UNION ALL SELECT 1 FROM playlist_videos WHERE private_id = $1 LIMIT 1`,
					[id]
				);
				if (still.rowCount) {
					console.log(`Web-ready video: ${id} -> ${copy.privateId} (large copy kept: still in use)`);
				} else {
					await destroyPrivate(id);
					console.log(`Web-ready video: ${id} -> ${copy.privateId}; large copy deleted`);
				}
			} catch (err) {
				console.error(`Web-ready copy of ${id} failed:`, err.message);
			}
		}
	} finally {
		running = false;
	}
	return done;
};

module.exports = { makeVideosWebReady, PENDING_SQL };
