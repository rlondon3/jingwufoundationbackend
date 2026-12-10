const {
	MediaStore,
	MediaError,
	CATEGORIES,
	parseYouTubeId,
	fetchYouTubeInfo,
} = require('../models/media');
const { authenticationToken, requireAdmin } = require('../middleware/auth');

/**
 * YouTube videos on /media: public listing, and admin add/edit/remove.
 */
const media_route = (app) => {
	const store = new MediaStore(app.locals.pool);

	const fail = (res, err, what) => {
		if (err instanceof MediaError) return res.status(err.status).json({ error: err.message });
		console.error(`${what} error:`, err);
		return res.status(500).json({ error: `Failed to ${what}` });
	};

	const videoId = (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id)) {
			res.status(400).json({ error: 'Invalid video id' });
			return null;
		}
		return id;
	};

	/** GET /media/videos?category=talks — published videos, newest first */
	app.get('/media/videos', async (req, res) => {
		const { category } = req.query;
		if (category && !CATEGORIES.includes(category)) {
			return res.status(400).json({ error: `category must be one of ${CATEGORIES.join(', ')}` });
		}
		try {
			return res.status(200).json(await store.listPublished(category));
		} catch (err) {
			return fail(res, err, 'list videos');
		}
	});

	/** GET /admin/media/videos — every video, drafts included */
	app.get('/admin/media/videos', authenticationToken, requireAdmin, async (req, res) => {
		try {
			return res.status(200).json(await store.listAll());
		} catch (err) {
			return fail(res, err, 'list videos');
		}
	});

	/** POST /admin/media/lookup { link } — the video id and YouTube's title, for the form preview */
	app.post('/admin/media/lookup', authenticationToken, requireAdmin, async (req, res) => {
		const youtubeId = parseYouTubeId(req.body?.link);
		if (!youtubeId) {
			return res.status(400).json({ error: 'That does not look like a YouTube link or embed code.' });
		}
		const info = await fetchYouTubeInfo(youtubeId);
		return res.status(200).json({ youtube_id: youtubeId, title: info?.title ?? null, channel: info?.channel ?? null });
	});

	/**
	 * POST /admin/media/videos
	 * { link | video_url, title, description, category, status }
	 * link: a YouTube link or embed code; video_url: a video uploaded to Cloudinary
	 */
	app.post('/admin/media/videos', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const { link, video_url, title, description, category, status } = req.body || {};
			let name = title;
			if (!video_url && (!name || !String(name).trim())) {
				// No title typed: use the one on YouTube
				const id = parseYouTubeId(link);
				name = id ? (await fetchYouTubeInfo(id))?.title : null;
			}
			const video = await store.create({ link, video_url, title: name, description, category, status });
			return res.status(201).json(video);
		} catch (err) {
			return fail(res, err, 'add video');
		}
	});

	/** PUT /admin/media/videos/:id { title?, description?, category?, status? } */
	app.put('/admin/media/videos/:id', authenticationToken, requireAdmin, async (req, res) => {
		const id = videoId(req, res);
		if (id === null) return;
		try {
			const video = await store.update(id, req.body || {});
			if (!video) return res.status(404).json({ error: 'Video not found' });
			return res.status(200).json(video);
		} catch (err) {
			return fail(res, err, 'update video');
		}
	});

	/** DELETE /admin/media/videos/:id */
	app.delete('/admin/media/videos/:id', authenticationToken, requireAdmin, async (req, res) => {
		const id = videoId(req, res);
		if (id === null) return;
		try {
			if (!(await store.remove(id))) return res.status(404).json({ error: 'Video not found' });
			return res.status(204).end();
		} catch (err) {
			return fail(res, err, 'delete video');
		}
	});
};

module.exports = media_route;
