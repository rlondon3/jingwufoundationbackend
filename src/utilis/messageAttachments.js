const crypto = require('crypto');

/**
 * Photos and files in Messages, kept private on Cloudinary ("authenticated":
 * no public address). The browser uploads straight to Cloudinary with signed
 * fields into the sender's own folder; the server checks the upload before the
 * message is saved, and the two people in the conversation get download links
 * that expire.
 */

const MAX_BYTES = 10 * 1024 * 1024;
const KINDS = {
	image: { resource: 'image', formats: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic'] },
	file: { resource: 'raw', formats: ['pdf', 'doc', 'docx', 'txt'] },
};

const env = () => {
	const cloud = process.env.CLOUDINARY_CLOUD_NAME;
	const key = process.env.CLOUDINARY_API_KEY;
	const secret = process.env.CLOUDINARY_API_SECRET;
	if (!cloud || !key || !secret) throw new Error('Cloudinary is not configured');
	return { cloud, key, secret };
};

const sign = (params, secret) =>
	crypto
		.createHash('sha1')
		.update(
			Object.keys(params)
				.sort()
				.map((k) => `${k}=${params[k]}`)
				.join('&') + secret
		)
		.digest('hex');

const folderFor = (userId) => `messages/u${userId}`;

class AttachmentError extends Error {}

/** Signed fields for the browser to upload one photo or file into the sender's folder */
const signedAttachmentUpload = (userId, kind) => {
	const k = KINDS[kind];
	if (!k) throw new AttachmentError('Unknown attachment type');
	const { cloud, key, secret } = env();
	const params = { folder: folderFor(userId), timestamp: Math.floor(Date.now() / 1000), type: 'authenticated' };
	if (k.resource === 'image') params.allowed_formats = k.formats.join(',');
	return {
		upload_url: `https://api.cloudinary.com/v1_1/${cloud}/${k.resource}/upload`,
		fields: { ...params, api_key: key, signature: sign(params, secret) },
		max_bytes: MAX_BYTES,
		formats: k.formats,
	};
};

const extOf = (id) => (/\.([a-z0-9]+)$/i.exec(id) || [])[1]?.toLowerCase() || '';

/**
 * Check an upload before it's attached: in the sender's folder, really on
 * Cloudinary, an allowed type, under the size limit. Returns what's stored.
 */
const verifyAttachment = async (userId, { id, kind, name } = {}) => {
	const k = KINDS[kind];
	if (!k || typeof id !== 'string' || !id.startsWith(`${folderFor(userId)}/`) || id.includes('..')) {
		throw new AttachmentError('That attachment was not found. Please attach it again.');
	}
	const { cloud, key, secret } = env();
	const res = await fetch(
		`https://api.cloudinary.com/v1_1/${cloud}/resources/${k.resource}/authenticated/${id.split('/').map(encodeURIComponent).join('/')}`,
		{ headers: { Authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}` }, signal: AbortSignal.timeout(30000) }
	);
	if (res.status === 404) throw new AttachmentError('That attachment was not found. Please attach it again.');
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(body.error?.message || `Cloudinary lookup failed (${res.status})`);
	const format = (body.format || extOf(id)).toLowerCase();
	if (!k.formats.includes(format)) {
		await destroyAttachment(id, kind).catch(() => {});
		throw new AttachmentError(`That file type isn't supported. Use ${k.formats.join(', ').toUpperCase()}.`);
	}
	if (Number(body.bytes) > MAX_BYTES) {
		await destroyAttachment(id, kind).catch(() => {});
		throw new AttachmentError('That file is over 10 MB.');
	}
	const clean = String(name || '').replace(/[\\/\r\n\t]/g, ' ').trim().slice(0, 120) || `attachment.${format}`;
	return { id, kind, format, bytes: Number(body.bytes) || null, name: clean };
};

/** A download link for one attachment, good for `hours` */
const attachmentUrl = (id, kind, format, hours = 6) => {
	const k = KINDS[kind];
	if (!k || !id) return null;
	const { cloud, key, secret } = env();
	const timestamp = Math.floor(Date.now() / 1000);
	const params = { public_id: id, type: 'authenticated', timestamp, expires_at: timestamp + hours * 3600 };
	if (k.resource === 'image' && format) params.format = format;
	return `https://api.cloudinary.com/v1_1/${cloud}/${k.resource}/download?${new URLSearchParams({
		...params,
		api_key: key,
		signature: sign(params, secret),
	})}`;
};

const destroyAttachment = async (id, kind) => {
	const k = KINDS[kind];
	if (!k || !id) return;
	const { cloud, key, secret } = env();
	const params = { public_id: id, type: 'authenticated', invalidate: 'true', timestamp: Math.floor(Date.now() / 1000) };
	const res = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/${k.resource}/destroy`, {
		method: 'POST',
		body: new URLSearchParams({ ...params, api_key: key, signature: sign(params, secret) }),
		signal: AbortSignal.timeout(30000),
	});
	const body = await res.json().catch(() => ({}));
	if (!res.ok || body.error) throw new Error(body.error?.message || `Cloudinary destroy failed (${res.status})`);
	return body.result;
};

/** Add attachment_url to messages that have one */
const withAttachmentUrls = (rows) => {
	const add = (m) => {
		if (!m?.attachment_id) return m;
		try {
			return { ...m, attachment_url: attachmentUrl(m.attachment_id, m.attachment_kind, m.attachment_format) };
		} catch {
			return m;
		}
	};
	return Array.isArray(rows) ? rows.map(add) : add(rows);
};

module.exports = {
	AttachmentError,
	MAX_BYTES,
	KINDS,
	signedAttachmentUpload,
	verifyAttachment,
	attachmentUrl,
	destroyAttachment,
	withAttachmentUrls,
};
