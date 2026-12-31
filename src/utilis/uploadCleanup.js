// utilis/uploadCleanup.js

/**
 * Removes files that were uploaded from the site's upload buttons but never
 * used: an image picked in an editor and then not saved, a replaced banner,
 * a video uploaded and abandoned. Once a day, every Cloudinary file tagged
 * "site-upload" (only uploads signed by POST /uploads/sign carry the tag)
 * that is over a day old and isn't mentioned anywhere in the database is
 * deleted.
 *
 * Files without the tag are never touched: the hard-coded site images, older
 * uploads, message attachments and feedback videos. A file that's hard-coded
 * into the site's code must not keep the tag.
 */
const TAG = 'site-upload';
const GRACE_MS = 24 * 60 * 60 * 1000;
const MAX_PER_RUN = 200;
const TYPES = ['image', 'video', 'raw'];

const cloudinaryAuth = () => {
	const { CLOUDINARY_CLOUD_NAME: cloud, CLOUDINARY_API_KEY: key, CLOUDINARY_API_SECRET: secret } = process.env;
	if (!cloud || !key || !secret) return null;
	return { cloud, header: 'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64') };
};

const listTagged = async (auth, type) => {
	const out = [];
	let cursor = '';
	do {
		const url = `https://api.cloudinary.com/v1_1/${auth.cloud}/resources/${type}/tags/${TAG}?max_results=500${cursor ? `&next_cursor=${encodeURIComponent(cursor)}` : ''}`;
		const res = await fetch(url, { headers: { Authorization: auth.header } });
		if (!res.ok) throw new Error(`Cloudinary list ${type}: ${res.status}`);
		const data = await res.json();
		out.push(...(data.resources || []));
		cursor = data.next_cursor || '';
	} while (cursor && out.length < 5000);
	return out;
};

// Every text-like column in the database, checked for the file's id
const textColumns = async (pool) =>
	(
		await pool.query(`
			SELECT c.table_name, c.column_name
			FROM information_schema.columns c
			JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
			WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
			  AND (c.data_type IN ('text', 'character varying', 'json', 'jsonb') OR c.data_type = 'ARRAY')
		`)
	).rows;

const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;

const isMentioned = async (pool, columns, publicId) => {
	if (!columns.length) return true;
	const checks = columns.map(
		({ table_name, column_name }) =>
			`(SELECT 1 FROM ${quote(table_name)} WHERE strpos(${quote(column_name)}::text, $1) > 0 LIMIT 1)`
	);
	const sql = `SELECT EXISTS (${checks.join(' UNION ALL ')}) AS used`;
	return (await pool.query(sql, [publicId])).rows[0].used;
};

const destroy = async (auth, type, publicIds) => {
	const qs = publicIds.map((id) => `public_ids[]=${encodeURIComponent(id)}`).join('&');
	const res = await fetch(`https://api.cloudinary.com/v1_1/${auth.cloud}/resources/${type}/upload?${qs}`, {
		method: 'DELETE',
		headers: { Authorization: auth.header },
	});
	if (!res.ok) throw new Error(`Cloudinary delete ${type}: ${res.status}`);
};

/** One pass. Returns the ids it deleted (or would delete, with dryRun). */
const cleanUnusedUploads = async (pool, { dryRun = false, graceMs = GRACE_MS } = {}) => {
	const auth = cloudinaryAuth();
	if (!auth) return [];
	const columns = await textColumns(pool);
	const removed = [];
	for (const type of TYPES) {
		const old = (await listTagged(auth, type)).filter((r) => Date.now() - new Date(r.created_at).getTime() > graceMs);
		const unused = [];
		for (const r of old) {
			if (removed.length + unused.length >= MAX_PER_RUN) break;
			// Any database trouble: keep the file
			if (!(await isMentioned(pool, columns, r.public_id))) unused.push(r.public_id);
		}
		for (let i = 0; i < unused.length; i += 100) {
			if (!dryRun) await destroy(auth, type, unused.slice(i, i + 100));
		}
		unused.forEach((id) => console.log(`Unused upload ${dryRun ? 'would be ' : ''}removed: ${type}/${id}`));
		removed.push(...unused.map((id) => `${type}/${id}`));
	}
	return removed;
};

const scheduleUploadCleanup = (pool) => {
	// Only the live server: a local copy shares the Cloudinary account but not
	// the live database, so every file would look unused there
	if (process.env.NODE_ENV !== 'production') return;
	const run = () =>
		cleanUnusedUploads(pool).catch((err) => console.error('Unused upload cleanup failed:', err.message));
	setTimeout(run, 10 * 60 * 1000).unref();
	setInterval(run, 24 * 60 * 60 * 1000).unref();
};

module.exports = { TAG, cleanUnusedUploads, scheduleUploadCleanup };
