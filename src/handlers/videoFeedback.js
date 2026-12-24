const { MembershipStore } = require('../models/membership');
const { MessageStore } = require('../models/message');
const { broadcastNewMessage } = require('./messageEvents');
const { authenticationToken, requireAdmin } = require('../middleware/auth');
const { sendMail, isConfigured } = require('../utilis/mailer');
const { escapeHtml } = require('../utilis/newsletterTemplate');
const { signedUpload, privateVideoInfo, playUrl, destroyPrivate } = require('../utilis/cloudinaryPrivate');
const { pacificMonth } = require('./membershipQa');

/**
 * Video feedback, a yearly Series Pass perk: one practice video a month
 * (calendar month, Pacific, no carry-over), up to 5 minutes, as a YouTube
 * link or a private upload. The instructor replies with text and a video
 * (link or upload) and deletes the member's upload once watched.
 */

const MAX_SECONDS = 5 * 60;
const MEMBER_FOLDER = 'video-feedback/members';
const REPLY_FOLDER = 'video-feedback/replies';
const SITE_URL = () => (process.env.FRONTEND_URL || 'https://www.jingwupai.org').replace(/\/$/, '');
const NOTIFY_TO = () => process.env.QA_NOTIFY_EMAIL || process.env.NEWSLETTER_REPLY_TO || 'admin@jingwupai.org';

class FeedbackError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.status = status;
	}
}
const fail = (res, err, what) => {
	if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
	console.error(`Video feedback: could not ${what}:`, err.message);
	return res.status(500).json({ error: `Could not ${what}. Please try again.` });
};

/** A YouTube watch, short or youtu.be link, normalised; null if it isn't one */
const youtubeUrl = (input) => {
	try {
		const url = new URL(String(input || '').trim());
		const host = url.hostname.replace(/^www\.|^m\./, '');
		let id = null;
		if (host === 'youtu.be') id = url.pathname.slice(1).split('/')[0];
		else if (host === 'youtube.com' || host === 'music.youtube.com') {
			if (url.pathname === '/watch') id = url.searchParams.get('v');
			else {
				const m = url.pathname.match(/^\/(shorts|embed|live)\/([^/?#]+)/);
				if (m) id = m[2];
			}
		}
		return id && /^[\w-]{6,20}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
	} catch {
		return null;
	}
};

/** An upload of ours in `folder`: its details, checked against the 5-minute limit */
const checkedUpload = async (videoId, folder) => {
	if (typeof videoId !== 'string' || !videoId.startsWith(`${folder}/`) || !/^[\w/-]+$/.test(videoId)) {
		throw new FeedbackError('That upload was not found. Please upload it again.');
	}
	const info = await privateVideoInfo(videoId);
	if (!info) throw new FeedbackError('That upload was not found. Please upload it again.');
	if (info.duration > MAX_SECONDS + 2) {
		await destroyPrivate(videoId).catch(() => {});
		throw new FeedbackError('The video is longer than 5 minutes. Please trim it and upload again.');
	}
	return info;
};

/** What a viewer sees of one review (play links expire) */
const present = (row, { admin = false } = {}) => ({
	id: row.id,
	month: row.month,
	created_at: row.created_at,
	note: row.note,
	// Removed once watched: neither the upload nor the link is shown any more
	youtube_url: row.video_deleted_at ? null : row.youtube_url,
	video_url: row.video_id && !row.video_deleted_at ? playUrl(row.video_id, row.video_format || 'mp4', 6) : null,
	video_deleted: !!row.video_deleted_at,
	duration_seconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
	reply_text: row.reply_text,
	reply_youtube_url: row.reply_youtube_url,
	reply_video_url: row.reply_video_id ? playUrl(row.reply_video_id, row.reply_video_format || 'mp4', 6) : null,
	replied_at: row.replied_at,
	...(admin && { user_id: row.user_id, name: row.name, email: row.email }),
});

const video_feedback_route = (app) => {
	const pool = app.locals.pool;
	const yearly = async (userId) => (await new MembershipStore(pool).planWithAccess(userId)) === 'yearly';

	/** GET /video-feedback: { eligible, used, next_on, reviews } for the signed-in member */
	app.get('/video-feedback', authenticationToken, async (req, res) => {
		try {
			const eligible = await yearly(req.user.id);
			const { key, next } = pacificMonth();
			const rows = (
				await pool.query('SELECT * FROM video_feedback WHERE user_id = $1 ORDER BY created_at DESC', [req.user.id])
			).rows;
			return res.json({
				eligible,
				used: rows.some((r) => r.month === key),
				next_on: next,
				max_seconds: MAX_SECONDS,
				reviews: rows.map((r) => present(r)),
			});
		} catch (err) {
			return fail(res, err, 'load your video reviews');
		}
	});

	/** POST /video-feedback/upload: signed fields to upload straight into private storage */
	app.post('/video-feedback/upload', authenticationToken, async (req, res) => {
		try {
			const admin = !!req.user.is_admin;
			if (!admin && !(await yearly(req.user.id))) throw new FeedbackError('Video feedback comes with the yearly Series Pass.', 403);
			return res.json(signedUpload(admin ? REPLY_FOLDER : MEMBER_FOLDER));
		} catch (err) {
			return fail(res, err, 'start the upload');
		}
	});

	/** POST /video-feedback { youtube_url | video_id, note }: this month's video */
	app.post('/video-feedback', authenticationToken, async (req, res) => {
		const userId = req.user.id;
		try {
			if (!(await yearly(userId))) throw new FeedbackError('Video feedback comes with the yearly Series Pass.', 403);
			const { youtube_url, video_id } = req.body || {};
			const note = String(req.body?.note || '').trim().slice(0, 3000);
			let link = null;
			let info = null;
			if (video_id) info = await checkedUpload(video_id, MEMBER_FOLDER);
			else {
				link = youtubeUrl(youtube_url);
				if (!link) throw new FeedbackError('Paste a YouTube link, or upload your video.');
			}
			const { key, next } = pacificMonth();
			const row = (
				await pool.query(
					`INSERT INTO video_feedback (user_id, month, youtube_url, video_id, video_format, duration_seconds, note)
					 VALUES ($1, $2, $3, $4, $5, $6, $7)
					 ON CONFLICT (user_id, month) DO NOTHING RETURNING *`,
					[userId, key, link, video_id || null, info?.format || null, info ? info.duration : null, note || null]
				)
			).rows[0];
			if (!row) {
				if (video_id) await destroyPrivate(video_id).catch(() => {});
				throw Object.assign(new FeedbackError("You've sent this month's video.", 409), { next });
			}

			// Tell the instructor (SES); replies go to the member
			if (isConfigured()) {
				const member = (await pool.query('SELECT name, email FROM users WHERE id = $1', [userId])).rows[0];
				const link_ = `${SITE_URL()}/app/admin/feedback#video-feedback`;
				const text = [
					`${member.name} sent a practice video for review.`,
					link ? `YouTube: ${link}` : `Uploaded video (${Math.round(info.duration)} s)`,
					note && `\nNote: ${note}`,
					`\nWatch and reply: ${link_}`,
				]
					.filter(Boolean)
					.join('\n');
				sendMail({
					to: NOTIFY_TO(),
					subject: `Video for review from ${member.name}`,
					text,
					html: `<div style="font-family:sans-serif;font-size:15px;line-height:1.5;max-width:600px">${escapeHtml(text)
						.replace(/\n/g, '<br>')
						.replace(escapeHtml(link_), `<a href="${escapeHtml(link_)}">${escapeHtml(link_)}</a>`)}</div>`,
					replyTo: member.email,
				}).catch((err) => console.error('Video feedback: email failed:', err.message));
			}
			return res.status(201).json({ review: present(row) });
		} catch (err) {
			if (err.next) return res.status(err.status).json({ error: err.message, next_on: err.next });
			return fail(res, err, 'send your video');
		}
	});

	/* Admin */

	/** GET /admin/video-feedback: every review, waiting ones first */
	app.get('/admin/video-feedback', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const rows = (
				await pool.query(
					`SELECT f.*, u.name, u.email FROM video_feedback f JOIN users u ON u.id = f.user_id
					 ORDER BY (f.replied_at IS NULL) DESC, f.created_at DESC LIMIT 200`
				)
			).rows;
			return res.json({ reviews: rows.map((r) => present(r, { admin: true })) });
		} catch (err) {
			return fail(res, err, 'load the video reviews');
		}
	});

	/** POST /admin/video-feedback/:id/reply { text, youtube_url | video_id } */
	app.post('/admin/video-feedback/:id/reply', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const id = Number(req.params.id);
			const text = String(req.body?.text || '').trim().slice(0, 10000);
			const { youtube_url, video_id } = req.body || {};
			let link = null;
			let info = null;
			if (video_id) info = await checkedUpload(video_id, REPLY_FOLDER);
			else if (youtube_url) {
				link = youtubeUrl(youtube_url);
				if (!link) throw new FeedbackError('That is not a YouTube link.');
			}
			if (!text && !link && !video_id) throw new FeedbackError('Write a reply or add a video.');
			const before = (await pool.query('SELECT reply_video_id FROM video_feedback WHERE id = $1', [id])).rows[0];
			if (!before) throw new FeedbackError('Review not found', 404);
			const row = (
				await pool.query(
					`UPDATE video_feedback SET reply_text = $2, reply_youtube_url = $3, reply_video_id = $4, reply_video_format = $5, replied_at = NOW()
					 WHERE id = $1 RETURNING *`,
					[id, text || null, link, video_id || null, info?.format || null]
				)
			).rows[0];
			// A replaced reply upload is removed
			if (before.reply_video_id && before.reply_video_id !== video_id) destroyPrivate(before.reply_video_id).catch(() => {});

			// Let the member know in Messages
			try {
				const message = await new MessageStore(pool).sendMessage(
					req.user.id,
					row.user_id,
					`Your video review is ready. Watch it on your dashboard: ${SITE_URL()}/app#video-feedback${text ? `\n\n${text}` : ''}`,
					null,
					null,
					'automated'
				);
				broadcastNewMessage(row.user_id, { conversationId: message.conversation_id, message });
			} catch (err) {
				console.error('Video feedback: reply message failed:', err.message);
			}
			const full = (await pool.query('SELECT f.*, u.name, u.email FROM video_feedback f JOIN users u ON u.id = f.user_id WHERE f.id = $1', [id])).rows[0];
			return res.json({ review: present(full, { admin: true }) });
		} catch (err) {
			return fail(res, err, 'send the reply');
		}
	});

	/** DELETE /admin/video-feedback/:id/video: remove the member's uploaded video (once watched) */
	app.delete('/admin/video-feedback/:id/video', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const row = (await pool.query('SELECT * FROM video_feedback WHERE id = $1', [Number(req.params.id)])).rows[0];
			if (!row) throw new FeedbackError('Review not found', 404);
			if (row.video_id && !row.video_deleted_at) await destroyPrivate(row.video_id);
			await pool.query('UPDATE video_feedback SET video_deleted_at = COALESCE(video_deleted_at, NOW()) WHERE id = $1', [row.id]);
			const full = (await pool.query('SELECT f.*, u.name, u.email FROM video_feedback f JOIN users u ON u.id = f.user_id WHERE f.id = $1', [row.id])).rows[0];
			return res.json({ review: present(full, { admin: true }) });
		} catch (err) {
			return fail(res, err, 'delete the video');
		}
	});
};

module.exports = { video_feedback_route, youtubeUrl, MAX_SECONDS };
