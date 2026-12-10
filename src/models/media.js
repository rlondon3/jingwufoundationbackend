const Joi = require('joi');

/** The three shelves of /media; the slug is stored, the label is shown */
const CATEGORIES = ['talks', 'demonstrations', 'teaching-moments'];
const STATUSES = ['draft', 'published'];

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * The 11-character video id from whatever was pasted: a watch, share,
 * shorts, live or embed link, a whole <iframe> embed code, or the bare id.
 * Returns null when no YouTube video can be found in it.
 */
const parseYouTubeId = (input) => {
	const text = String(input ?? '').trim();
	if (!text) return null;
	if (YOUTUBE_ID.test(text)) return text;

	// An embed code: use the address in its src="..."
	const src = /src=["']([^"']+)["']/i.exec(text);
	const raw = src ? src[1] : text;

	let url;
	try {
		url = new URL(raw.startsWith('//') ? `https:${raw}` : /^https?:/i.test(raw) ? raw : `https://${raw}`);
	} catch {
		return null;
	}
	const host = url.hostname.replace(/^(www\.|m\.|music\.)/, '');
	let id = null;
	if (host === 'youtu.be') {
		id = url.pathname.split('/')[1];
	} else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
		id = url.searchParams.get('v');
		if (!id) {
			const m = /^\/(?:embed|shorts|live|v)\/([^/?#]+)/.exec(url.pathname);
			if (m) id = m[1];
		}
	}
	return id && YOUTUBE_ID.test(id) ? id : null;
};

/**
 * A video uploaded to our Cloudinary account: its https delivery address,
 * as the upload widget returns it. Anything else is refused, so the media
 * page only ever plays files from our own account.
 */
const parseCloudinaryVideoUrl = (input) => {
	let url;
	try {
		url = new URL(String(input ?? '').trim());
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' || url.hostname !== 'res.cloudinary.com') return null;
	const [, cloud, resource, delivery] = url.pathname.split('/');
	const ownCloud = process.env.CLOUDINARY_CLOUD_NAME;
	if (ownCloud && cloud !== ownCloud) return null;
	if (resource !== 'video' || delivery !== 'upload') return null;
	return `${url.origin}${url.pathname}`;
};

/**
 * Title and channel from YouTube's public oEmbed endpoint (no API key).
 * Null if YouTube doesn't answer, or the video is private or removed.
 */
const fetchYouTubeInfo = async (youtubeId) => {
	try {
		const watch = `https://www.youtube.com/watch?v=${youtubeId}`;
		const res = await fetch(
			`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch)}`,
			{ signal: AbortSignal.timeout(5000) }
		);
		if (!res.ok) return null;
		const data = await res.json();
		return { title: data.title || null, channel: data.author_name || null };
	} catch {
		return null;
	}
};

const videoSchema = Joi.object({
	title: Joi.string().trim().min(1).max(255).required(),
	description: Joi.string().allow('', null).max(5000),
	category: Joi.string().valid(...CATEGORIES).required(),
	status: Joi.string().valid(...STATUSES).default('published'),
});

const updateSchema = Joi.object({
	title: Joi.string().trim().min(1).max(255),
	description: Joi.string().allow('', null).max(5000),
	category: Joi.string().valid(...CATEGORIES),
	status: Joi.string().valid(...STATUSES),
}).min(1);

class MediaError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.status = status;
	}
}

class MediaStore {
	constructor(pool) {
		this.pool = pool;
	}

	/** Published videos, newest first, optionally one category */
	async listPublished(category) {
		const params = [];
		let where = `status = 'published'`;
		if (category) {
			params.push(category);
			where += ` AND category = $1`;
		}
		const { rows } = await this.pool.query(
			`SELECT id, source, youtube_id, video_url, title, description, category, published_at, updated_at
			 FROM media_videos WHERE ${where}
			 ORDER BY published_at DESC NULLS LAST, id DESC`,
			params
		);
		return rows;
	}

	/** Every video, drafts included, for the admin */
	async listAll() {
		const { rows } = await this.pool.query(
			`SELECT * FROM media_videos ORDER BY COALESCE(published_at, created_at) DESC, id DESC`
		);
		return rows;
	}

	/**
	 * A YouTube video from { link }, or an uploaded one from { video_url }
	 * (a Cloudinary address from our account).
	 */
	async create({ link, video_url, ...fields }) {
		let source;
		let youtubeId = null;
		let videoUrl = null;
		if (video_url) {
			videoUrl = parseCloudinaryVideoUrl(video_url);
			if (!videoUrl) throw new MediaError('That is not a video uploaded to our Cloudinary account.');
			source = 'cloudinary';
		} else {
			youtubeId = parseYouTubeId(link);
			if (!youtubeId) throw new MediaError('That does not look like a YouTube link or embed code.');
			source = 'youtube';
		}
		const { value, error } = videoSchema.validate(fields);
		if (error) throw new MediaError(error.details[0].message);
		try {
			const { rows } = await this.pool.query(
				`INSERT INTO media_videos (source, youtube_id, video_url, title, description, category, status, published_at)
				 VALUES ($1, $2, $3, $4, $5, $6, $7::varchar, CASE WHEN $7::varchar = 'published' THEN NOW() END)
				 RETURNING *`,
				[source, youtubeId, videoUrl, value.title, value.description || null, value.category, value.status]
			);
			return rows[0];
		} catch (err) {
			if (err.code === '23505') throw new MediaError('This video is already on the media page.', 409);
			throw err;
		}
	}

	async update(id, fields) {
		const { value, error } = updateSchema.validate(fields);
		if (error) throw new MediaError(error.details[0].message);
		const { rows } = await this.pool.query(
			`UPDATE media_videos SET
				title = COALESCE($2::varchar, title),
				description = CASE WHEN $3::boolean THEN $4::text ELSE description END,
				category = COALESCE($5::varchar, category),
				status = COALESCE($6::varchar, status),
				-- first publication sets the date; unpublishing keeps it
				published_at = CASE WHEN COALESCE($6::varchar, status) = 'published'
					THEN COALESCE(published_at, NOW()) ELSE published_at END,
				updated_at = NOW()
			 WHERE id = $1 RETURNING *`,
			[
				id,
				value.title ?? null,
				'description' in value,
				value.description || null,
				value.category ?? null,
				value.status ?? null,
			]
		);
		return rows[0] || null;
	}

	async remove(id) {
		const { rowCount } = await this.pool.query('DELETE FROM media_videos WHERE id = $1', [id]);
		return rowCount > 0;
	}
}

module.exports = {
	MediaStore,
	MediaError,
	CATEGORIES,
	parseYouTubeId,
	parseCloudinaryVideoUrl,
	fetchYouTubeInfo,
};
