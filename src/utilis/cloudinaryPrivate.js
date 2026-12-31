const crypto = require('crypto');

/**
 * Private playlist videos on Cloudinary.
 *
 * Playlist videos are kept as "authenticated" assets: their plain address
 * returns 401. Students get
 *   - a play link that expires (Cloudinary's private download URL), only for
 *     videos they're allowed to watch, and
 *   - signed still images. A signature covers one exact transformation, so a
 *     thumbnail's address can't be edited into the video's.
 */

const env = () => {
	const cloud = process.env.CLOUDINARY_CLOUD_NAME;
	const key = process.env.CLOUDINARY_API_KEY;
	const secret = process.env.CLOUDINARY_API_SECRET;
	if (!cloud || !key || !secret) throw new Error('Cloudinary is not configured');
	return { cloud, key, secret };
};

/** Cloudinary API signature: sorted params joined with &, then the secret */
const apiSignature = (params, secret) =>
	crypto
		.createHash('sha1')
		.update(
			Object.keys(params)
				.sort()
				.map((k) => `${k}=${params[k]}`)
				.join('&') + secret
		)
		.digest('hex');

const signedForm = (params) => {
	const { key, secret } = env();
	const timestamp = Math.floor(Date.now() / 1000);
	const { file, ...rest } = params; // the file itself isn't signed
	const signed = { ...rest, timestamp };
	return new URLSearchParams({ ...signed, ...(file ? { file } : {}), api_key: key, signature: apiSignature(signed, secret) });
};

const callApi = async (action, params, timeoutMs = 120000) => {
	const { cloud } = env();
	const res = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/video/${action}`, {
		method: 'POST',
		body: signedForm(params),
		signal: AbortSignal.timeout(timeoutMs),
	});
	const body = await res.json().catch(() => ({}));
	if (!res.ok || body.error) throw new Error(body.error?.message || `Cloudinary ${action} failed (${res.status})`);
	return body;
};

/** "https://res.cloudinary.com/x/video/upload/v123/folder/My_Video.mp4" -> { publicId: "folder/My_Video", format: "mp4" } */
const parsePublicVideo = (url) => {
	const path = new URL(url).pathname.split('/').slice(4); // after /<cloud>/video/upload/
	const versionAt = path.findIndex((s) => /^v\d+$/.test(s));
	let rest = versionAt >= 0 ? path.slice(versionAt + 1) : path;
	// No version: skip leading transformation segments such as "q_auto,f_auto"
	if (versionAt < 0) while (rest.length > 1 && /^[a-z]{1,3}_[^,]+(,[a-z]{1,3}_[^,]+)*$/.test(rest[0])) rest = rest.slice(1);
	const file = rest.join('/');
	const m = /^(.+)\.([a-z0-9]+)$/i.exec(file);
	return m ? { publicId: m[1], format: m[2].toLowerCase() } : { publicId: file, format: 'mp4' };
};

const privateIdFor = (publicId, folder = 'playlists/private') =>
	`${folder}/${publicId.split('/').pop().slice(0, 80)}_${crypto.randomBytes(4).toString('hex')}`;

/**
 * Make the private copy a playlist plays from.
 *
 * The copy is made from Cloudinary's web-optimized version (H.264, q_auto,
 * index at the front so it starts at once): a 112 MB phone video becomes
 * about 20 MB. If Cloudinary can't convert it on the fly (very large files),
 * the original is copied instead.
 *
 *  move = true: a file uploaded just for the playlist; the public upload is
 *               deleted afterwards, so no public copy is left.
 *  move = false: a video that's also used elsewhere (an article, the media
 *                page); the public one is left alone.
 */
const makePrivate = async (publicUrl, { move, folder }) => {
	const { publicId, format } = parsePublicVideo(publicUrl);
	const target = privateIdFor(publicId, folder);
	const optimized = publicUrl.replace('/video/upload/', '/video/upload/q_auto,vc_h264/').replace(/\.[a-z0-9]+$/i, '.mp4');
	let result;
	try {
		// Converted on the fly: already web-ready
		result = await callApi('upload', { file: optimized, public_id: `${target}_web`, type: 'authenticated' }, 600000);
	} catch (err) {
		console.warn(`Optimized copy of ${publicId} failed (${err.message}); copying the original`);
		result = await callApi('upload', { file: publicUrl, public_id: target, type: 'authenticated' }, 600000);
	}
	if (move) {
		await callApi('destroy', { public_id: publicId, type: 'upload', invalidate: 'true' }).catch((err) =>
			console.error(`Could not delete the public upload ${publicId}:`, err.message)
		);
	}
	return { privateId: result.public_id, format: result.format || format, duration: result.duration ?? null };
};

/** Delete a public upload (and its cached copies on the CDN) */
const destroyPublic = (publicId) => callApi('destroy', { public_id: publicId, type: 'upload', invalidate: 'true' });

const destroyPrivate = (privateId) =>
	callApi('destroy', { public_id: privateId, type: 'authenticated', invalidate: 'true' });

/**
 * A play link for <video> (supports seeking), good for `hours`: 20 minutes by
 * default, so a shared link soon stops working. The players fetch a fresh one
 * when it runs out (GET /lessons/:id/play-url, /playlist-videos/:id/play-url).
 */
/**
 * How long a play link lasts for a video `seconds` long: 1.5 times its length
 * plus 2 minutes, at least 5 minutes and at most 3 hours (20 minutes when the
 * length isn't known). Pausing past it is fine: the player gets a fresh link.
 */
const linkHours = (seconds) => {
	const s = Number(seconds);
	if (!(s > 0)) return 1 / 3;
	return Math.min(3 * 3600, Math.max(5 * 60, s * 1.5 + 120)) / 3600;
};

const playUrl = (privateId, format, hours = 1 / 3) => {
	const { cloud, key, secret } = env();
	const timestamp = Math.floor(Date.now() / 1000);
	const params = { public_id: privateId, format, type: 'authenticated', timestamp, expires_at: timestamp + Math.round(hours * 3600) };
	return `https://api.cloudinary.com/v1_1/${cloud}/video/download?${new URLSearchParams({
		...params,
		api_key: key,
		signature: apiSignature(params, secret),
	})}`;
};

/** A signed address of one transformation of a private video (a signature covers exactly that transformation) */
const signedDelivery = (privateId, t, ext) => {
	const { cloud, secret } = env();
	const path = `${t}/${privateId}.${ext}`;
	const sig = crypto
		.createHash('sha1')
		.update(path + secret)
		.digest('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.slice(0, 8);
	return `https://res.cloudinary.com/${cloud}/video/authenticated/s--${sig}--/${path}`;
};

/** A signed still taken `seconds` into the video (2 s by default: the title card) */
const stillUrl = (privateId, width = 640, seconds = 2) => {
	const at = Math.max(0, Math.round(Number(seconds ?? 2) * 10) / 10);
	return signedDelivery(privateId, `so_${at},w_${width},c_limit,q_auto`, 'jpg');
};

/**
 * Web-ready private copies. A copy of a large original keeps its size and
 * puts its index at the end, so a browser waits through two slow requests
 * before playing. Cloudinary converts it in the background (H.264, q_auto,
 * at most 1080p, index first: a 357 MB lesson became 46 MB), and the result
 * is saved as its own private video, "<id>_web", still played through
 * expiring links. The original copy is kept.
 */
const WEB = 'q_auto,vc_h264,w_1920,c_limit';

/** A private video's derived (converted) files as Cloudinary lists them */
const derivedOf = async (privateId) => {
	const { cloud, key, secret } = env();
	const res = await fetch(
		`https://api.cloudinary.com/v1_1/${cloud}/resources/video/authenticated/${privateId.split('/').map(encodeURIComponent).join('/')}`,
		{ headers: { Authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}` }, signal: AbortSignal.timeout(30000) }
	);
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(body.error?.message || `Cloudinary lookup failed (${res.status})`);
	return body.derived || [];
};
const isWebReady = (privateId) => /_web$/.test(privateId || '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const webCopy = async (privateId, { waitMs = 3 * 3600 * 1000, everyMs = 30 * 1000 } = {}) => {
	if (isWebReady(privateId)) return null;
	await callApi('explicit', { public_id: privateId, type: 'authenticated', eager: `${WEB}/mp4`, eager_async: 'true' });
	const url = signedDelivery(privateId, WEB, 'mp4');
	// Done when Cloudinary lists the converted version among the video's derived files
	// (asking for the file itself would start a second, on-the-fly conversion)
	const until = Date.now() + waitMs;
	for (;;) {
		const derived = await derivedOf(privateId).catch(() => []);
		if (derived.some((d) => String(d.transformation || '').startsWith(WEB))) break;
		if (Date.now() > until) throw new Error('Cloudinary did not finish converting it in time');
		await sleep(everyMs);
	}
	const result = await callApi('upload', { file: url, public_id: `${privateId}_web`, type: 'authenticated', overwrite: 'true' }, 900000);
	return { privateId: result.public_id, format: result.format || 'mp4', duration: result.duration ?? null };
};

/**
 * Signed fields for a browser to upload a video straight into private
 * storage (type "authenticated": no public address), into `folder`.
 */
const signedUpload = (folder) => {
	const { cloud, key, secret } = env();
	const timestamp = Math.floor(Date.now() / 1000);
	const params = { folder, timestamp, type: 'authenticated' };
	return { cloud, api_key: key, ...params, signature: apiSignature(params, secret) };
};

/** A private video's details from Cloudinary (duration, format, bytes), or null */
const privateVideoInfo = async (privateId) => {
	const { cloud, key, secret } = env();
	const res = await fetch(
		`https://api.cloudinary.com/v1_1/${cloud}/resources/video/authenticated/${privateId.split('/').map(encodeURIComponent).join('/')}?media_metadata=true`,
		{ headers: { Authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}` }, signal: AbortSignal.timeout(30000) }
	);
	if (res.status === 404) return null;
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(body.error?.message || `Cloudinary lookup failed (${res.status})`);
	return { duration: Number(body.duration) || 0, format: body.format, bytes: body.bytes };
};

module.exports = {
	makePrivate,
	destroyPrivate,
	destroyPublic,
	playUrl,
	linkHours,
	stillUrl,
	parsePublicVideo,
	signedUpload,
	privateVideoInfo,
	webCopy,
	isWebReady,
};
