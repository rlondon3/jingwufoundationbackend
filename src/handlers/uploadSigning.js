const crypto = require('crypto');
const { authenticationToken } = require('../middleware/auth');
const { rateLimit } = require('../utilis/rateLimit');
const { TAG, scheduleUploadCleanup } = require('../utilis/uploadCleanup');

/**
 * Signed uploads to Cloudinary for the site's own upload buttons, replacing
 * the unsigned upload preset (which let anyone on the internet upload files
 * to the account). The admin can sign any upload; members only their profile
 * photo (avatars folder). Videos for feedback have their own signer.
 *
 * POST /uploads/sign { params } -> { signature, api_key, cloud_name }
 */
const NOT_SIGNED = new Set(['file', 'cloud_name', 'resource_type', 'api_key', 'signature']);
const MEMBER_KEYS = new Set(['folder', 'timestamp', 'upload_preset', 'source', 'tags']);

const cloudinarySignature = (params, secret) =>
	crypto
		.createHash('sha1')
		.update(
			Object.keys(params)
				.sort()
				.map((k) => `${k}=${Array.isArray(params[k]) ? params[k].join(',') : params[k]}`)
				.join('&') + secret
		)
		.digest('hex');

const upload_signing_route = (app) => {
	scheduleUploadCleanup(app.locals.pool);

	// The upload widget needs the (public) API key before it asks for signatures
	app.get('/uploads/key', authenticationToken, (req, res) => {
		const { CLOUDINARY_CLOUD_NAME: cloud, CLOUDINARY_API_KEY: key } = process.env;
		if (!cloud || !key) return res.status(503).json({ error: 'Uploads are not set up' });
		return res.json({ api_key: key, cloud_name: cloud });
	});

	app.post('/uploads/sign', authenticationToken, rateLimit({ windowMs: 60 * 1000, max: 60 }), (req, res) => {
		const { CLOUDINARY_CLOUD_NAME: cloud, CLOUDINARY_API_KEY: key, CLOUDINARY_API_SECRET: secret } = process.env;
		if (!cloud || !key || !secret) return res.status(503).json({ error: 'Uploads are not set up' });

		const raw = req.body?.params;
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return res.status(400).json({ error: 'Nothing to sign' });
		const params = {};
		for (const [k, v] of Object.entries(raw)) {
			if (NOT_SIGNED.has(k) || v === undefined || v === null || v === '') continue;
			if (typeof v === 'object' && !Array.isArray(v)) return res.status(400).json({ error: `Can't sign ${k}` });
			params[k] = v;
		}

		const ts = Number(params.timestamp);
		if (!ts || Math.abs(Date.now() / 1000 - ts) > 3600) return res.status(400).json({ error: 'Upload time is missing or out of date' });

		// Every site upload carries the tag, so unused ones can be cleaned up
		if (!String(params.tags || '').split(',').map((t) => t.trim()).includes(TAG)) {
			return res.status(400).json({ error: 'Upload is missing its site-upload tag' });
		}

		if (!req.user.is_admin) {
			const extra = Object.keys(params).filter((k) => !MEMBER_KEYS.has(k));
			if (params.folder !== 'avatars' || extra.length) {
				return res.status(403).json({ error: 'Members can upload only a profile photo here' });
			}
		}

		return res.json({ signature: cloudinarySignature(params, secret), api_key: key, cloud_name: cloud });
	});
};

module.exports = { upload_signing_route, cloudinarySignature };
