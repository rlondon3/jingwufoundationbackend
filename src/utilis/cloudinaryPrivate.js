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
		result = await callApi('upload', { file: optimized, public_id: target, type: 'authenticated' }, 600000);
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

/** A play link for <video>, good for `hours` (supports seeking) */
const playUrl = (privateId, format, hours = 6) => {
	const { cloud, key, secret } = env();
	const timestamp = Math.floor(Date.now() / 1000);
	const params = { public_id: privateId, format, type: 'authenticated', timestamp, expires_at: timestamp + hours * 3600 };
	return `https://api.cloudinary.com/v1_1/${cloud}/video/download?${new URLSearchParams({
		...params,
		api_key: key,
		signature: apiSignature(params, secret),
	})}`;
};

/** A signed still taken `seconds` into the video (2 s by default: the title card) */
const stillUrl = (privateId, width = 640, seconds = 2) => {
	const { cloud, secret } = env();
	const at = Math.max(0, Math.round(Number(seconds ?? 2) * 10) / 10);
	const t = `so_${at},w_${width},c_limit,q_auto`;
	const path = `${t}/${privateId}.jpg`;
	const sig = crypto
		.createHash('sha1')
		.update(path + secret)
		.digest('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.slice(0, 8);
	return `https://res.cloudinary.com/${cloud}/video/authenticated/s--${sig}--/${path}`;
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

module.exports = { makePrivate, destroyPrivate, destroyPublic, playUrl, stillUrl, parsePublicVideo, signedUpload, privateVideoInfo };
