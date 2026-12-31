const { PlaylistStore, PlaylistError } = require('../models/playlist');
const { MembershipStore } = require('../models/membership');
const { authenticationToken, requireAdmin } = require('../middleware/auth');
const { sendMail, isConfigured } = require('../utilis/mailer');
const { renderConfirmEmail, renderUnlockedEmail } = require('../utilis/inviteEmails');
const { isDisposableEmail } = require('../utilis/newsletterGift');
const { rateLimit } = require('../utilis/rateLimit');

const SITE_URL = () => (process.env.FRONTEND_URL || 'https://www.jingwupai.org').replace(/\/$/, '');

/** The sign-up link a student shares to unlock a playlist */
const inviteUrl = (code) => `${SITE_URL()}/app/login?signup&invite=${encodeURIComponent(code)}`;

/**
 * Send the "confirm your email" message to a friend who signed up through
 * an invite. Never throws: a failed email mustn't fail the sign-up.
 */
const sendInviteConfirmation = async (pool, user) => {
	try {
		if (!isConfigured()) return;
		const store = new PlaylistStore(pool);
		const info = await pool.query(
			`SELECT p.title FROM playlist_invite_signups s
			 JOIN playlist_invites i ON i.id = s.invite_id JOIN playlists p ON p.id = i.playlist_id
			 WHERE s.invitee_id = $1`,
			[user.id]
		);
		const token = await store.createEmailToken(user.id);
		const { subject, html, text } = renderConfirmEmail({
			name: user.name,
			token,
			playlistTitle: info.rows[0]?.title,
		});
		await sendMail({ to: user.email, subject, html, text });
	} catch (err) {
		console.error('Invite confirmation email failed:', err.message);
	}
};

/**
 * Called after an account is created: if it came through an invite link
 * (and isn't a throwaway inbox), remember it and email a confirmation link.
 */
const handleInviteSignup = async (pool, user, inviteCode) => {
	if (!inviteCode || isDisposableEmail(user.email)) return;
	try {
		const store = new PlaylistStore(pool);
		if (await store.recordSignup(inviteCode, user.id)) {
			await sendInviteConfirmation(pool, user);
		}
	} catch (err) {
		console.error('Invite sign-up error:', err.message);
	}
};

const playlists_route = (app) => {
	const pool = app.locals.pool;
	const store = new PlaylistStore(pool);

	const fail = (res, err, what) => {
		if (err instanceof PlaylistError) return res.status(err.status).json({ error: err.message });
		console.error(`${what} error:`, err);
		return res.status(500).json({ error: `Failed to ${what}` });
	};

	const idParam = (req, res, name = 'id') => {
		const id = Number(req.params[name]);
		if (!Number.isInteger(id)) {
			res.status(400).json({ error: 'Invalid id' });
			return null;
		}
		return id;
	};

	/* ─── Students ─── */

	/** GET /playlists — published playlists with each video's locked state, and the featured video */
	/** A fresh play link for one video, when the one the player has runs out (same access as GET /playlists) */
	app.get('/playlist-videos/:id/play-url', authenticationToken, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		try {
			const members = new MembershipStore(pool);
			const hasPass = !req.user.is_admin && (await members.hasAccess(req.user.id));
			const pass = hasPass ? await members.playlistAccess(req.user.id) : null;
			const data = await store.forStudent(req.user.id, !!req.user.is_admin, pass, false);
			const video = data.playlists.flatMap((p) => p.videos).find((v) => v.id === id);
			if (!video?.play_url) return res.status(403).json({ error: 'This video is not open to you' });
			return res.status(200).json({ play_url: video.play_url });
		} catch (err) {
			return fail(res, err, 'load the video');
		}
	});

	app.get('/playlists', authenticationToken, async (req, res) => {
		try {
			// The Series Pass unlocks playlists: yearly every one; monthly those that aren't a Series' and the picked Series' (plus what came out before they left an earlier pick)
			const members = new MembershipStore(pool);
			const hasPass = !req.user.is_admin && (await members.hasAccess(req.user.id));
			const pass = hasPass ? await members.playlistAccess(req.user.id) : null;
			// Series Pass articles also open during the free period
			const articlesOpen = hasPass || (!req.user.is_admin && (await new MembershipStore(pool).seriesArticlesOpen(req.user.id)));
			const data = await store.forStudent(req.user.id, !!req.user.is_admin, pass, articlesOpen);
			data.has_pass = hasPass;
			const pending = await store.pendingInvites(req.user.id);
			data.playlists = data.playlists.map((p) => ({ ...p, pending_invites: pending[p.id] || 0 }));
			return res.status(200).json(data);
		} catch (err) {
			return fail(res, err, 'load playlists');
		}
	});

	/** GET /playlists/new — videos uploaded since the student last opened the bell (newest few, and how many) */
	app.get('/playlists/new', authenticationToken, async (req, res) => {
		try {
			return res.status(200).json(await store.newVideos(req.user.id));
		} catch (err) {
			return fail(res, err, 'load new videos');
		}
	});

	/** POST /playlists/seen — the student opened the bell */
	app.post('/playlists/seen', authenticationToken, async (req, res) => {
		try {
			await store.markVideosSeen(req.user.id);
			return res.status(204).end();
		} catch (err) {
			return fail(res, err, 'mark videos seen');
		}
	});

	/**
	 * GET /playlist-videos/:id/still — public: a YouTube video's still, sent
	 * through here so a locked video's YouTube id never reaches the browser.
	 */
	app.get('/playlist-videos/:id/still', rateLimit({ windowMs: 60_000, max: 120 }), async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		try {
			const youtubeId = await store.youtubeStillId(id);
			if (!youtubeId) return res.status(404).end();
			const img = await fetch(`https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg`, { signal: AbortSignal.timeout(10000) });
			if (!img.ok) return res.status(404).end();
			res.set('Content-Type', 'image/jpeg');
			res.set('Cache-Control', 'public, max-age=86400');
			res.set('Cross-Origin-Resource-Policy', 'cross-origin'); // shown on the website, a different origin
			return res.send(Buffer.from(await img.arrayBuffer()));
		} catch (err) {
			return fail(res, err, 'load still');
		}
	});

	/** POST /playlists/:id/invite — this student's invite link for a playlist */
	app.post('/playlists/:id/invite', authenticationToken, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		try {
			const code = await store.inviteFor(id, req.user.id);
			return res.status(200).json({ code, url: inviteUrl(code) });
		} catch (err) {
			return fail(res, err, 'create invite');
		}
	});

	/** GET /invites/:code — public: the playlist and inviter, for the sign-up page */
	app.get('/invites/:code', rateLimit({ windowMs: 60_000, max: 30 }), async (req, res) => {
		try {
			const info = await store.inviteInfo(req.params.code);
			if (!info) return res.status(404).json({ error: 'This invite link is not valid.' });
			return res.status(200).json(info);
		} catch (err) {
			return fail(res, err, 'read invite');
		}
	});

	/**
	 * POST /user/verify-email { token } — public: confirm an email address.
	 * If the account came through an invite, the playlist unlocks for both.
	 */
	app.post('/user/verify-email', rateLimit({ windowMs: 60_000, max: 20 }), async (req, res) => {
		try {
			const userId = await store.useEmailToken(req.body?.token);
			if (!userId) {
				return res.status(400).json({ error: 'This confirmation link has expired or was already used.' });
			}
			const accepted = await store.acceptInvite(userId);
			let playlistTitle = null;
			if (accepted) {
				const r = await pool.query(
					`SELECT p.title, u.name, u.email FROM playlists p, users u WHERE p.id = $1 AND u.id = $2`,
					[accepted.playlist_id, accepted.inviter_id]
				);
				const row = r.rows[0];
				playlistTitle = row?.title ?? null;
				if (row && isConfigured()) {
					const { subject, html, text } = renderUnlockedEmail({ name: row.name, playlistTitle: row.title });
					sendMail({ to: row.email, subject, html, text }).catch((e) =>
						console.error('Unlocked email failed:', e.message)
					);
				}
			}
			return res.status(200).json({ verified: true, unlocked_playlist: playlistTitle });
		} catch (err) {
			return fail(res, err, 'confirm email');
		}
	});

	/** POST /user/resend-confirmation — signed in: send the confirmation email again */
	app.post(
		'/user/resend-confirmation',
		authenticationToken,
		rateLimit({ windowMs: 10 * 60_000, max: 3 }),
		async (req, res) => {
			try {
				const r = await pool.query(
					`SELECT u.id, u.name, u.email, u.email_verified_at,
					        EXISTS (SELECT 1 FROM playlist_invite_signups s WHERE s.invitee_id = u.id) AS invited
					 FROM users u WHERE u.id = $1`,
					[req.user.id]
				);
				const user = r.rows[0];
				if (!user) return res.status(404).json({ error: 'Account not found' });
				if (user.email_verified_at) return res.status(200).json({ sent: false, verified: true });
				if (!user.invited) return res.status(400).json({ error: 'There is nothing to confirm for this account.' });
				await sendInviteConfirmation(pool, user);
				return res.status(200).json({ sent: true });
			} catch (err) {
				return fail(res, err, 'resend confirmation');
			}
		}
	);

	/** GET /user/invite-status — signed in: whether this account still needs to confirm its email */
	app.get('/user/invite-status', authenticationToken, async (req, res) => {
		try {
			const r = await pool.query(
				`SELECT u.email, u.email_verified_at, p.title AS playlist_title, s.accepted_at
				 FROM users u
				 LEFT JOIN playlist_invite_signups s ON s.invitee_id = u.id
				 LEFT JOIN playlist_invites i ON i.id = s.invite_id
				 LEFT JOIN playlists p ON p.id = i.playlist_id
				 WHERE u.id = $1`,
				[req.user.id]
			);
			const row = r.rows[0];
			if (!row) return res.status(404).json({ error: 'Account not found' });
			return res.status(200).json({
				needs_confirmation: !!row.playlist_title && !row.accepted_at && !row.email_verified_at,
				email: row.email,
				playlist_title: row.playlist_title,
			});
		} catch (err) {
			return fail(res, err, 'load invite status');
		}
	});

	/* ─── Admin ─── */

	app.get('/admin/playlists', authenticationToken, requireAdmin, async (req, res) => {
		try {
			return res.status(200).json(await store.listAll());
		} catch (err) {
			return fail(res, err, 'load playlists');
		}
	});

	app.post('/admin/playlists', authenticationToken, requireAdmin, async (req, res) => {
		try {
			return res.status(201).json(await store.createPlaylist(req.body || {}));
		} catch (err) {
			return fail(res, err, 'create playlist');
		}
	});

	app.put('/admin/playlists/:id', authenticationToken, requireAdmin, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		try {
			return res.status(200).json(await store.updatePlaylist(id, req.body || {}));
		} catch (err) {
			return fail(res, err, 'update playlist');
		}
	});

	app.delete('/admin/playlists/:id', authenticationToken, requireAdmin, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		try {
			await store.deletePlaylist(id);
			return res.status(204).end();
		} catch (err) {
			return fail(res, err, 'delete playlist');
		}
	});

	/** POST /admin/playlists/:id/videos { link | video_url, uploaded, title, description } */
	app.post('/admin/playlists/:id/videos', authenticationToken, requireAdmin, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		try {
			return res.status(201).json(await store.addVideo(id, req.body || {}));
		} catch (err) {
			return fail(res, err, 'add video');
		}
	});

	/** PUT /admin/playlists/:id/order { order: [videoId, ...] } */
	app.put('/admin/playlists/:id/order', authenticationToken, requireAdmin, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		try {
			await store.reorder(id, req.body?.order);
			return res.status(204).end();
		} catch (err) {
			return fail(res, err, 'reorder videos');
		}
	});

	/**
	 * POST /admin/playlists/:id/series { course_id }: "Start from a playlist".
	 * Its videos become lessons of the Series; the playlist follows the Series from then on.
	 */
	app.post('/admin/playlists/:id/series', authenticationToken, requireAdmin, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		const courseId = Number(req.body?.course_id);
		if (!Number.isInteger(courseId)) return res.status(400).json({ error: 'course_id is required' });
		try {
			return res.status(201).json(await store.toSeries(id, courseId));
		} catch (err) {
			return fail(res, err, 'start the Series from the playlist');
		}
	});

	/** POST /admin/playlists/:id/make-series: "Turn into a Series" -> { course_id, module_id, lessons } */
	app.post('/admin/playlists/:id/make-series', authenticationToken, requireAdmin, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		try {
			return res.status(201).json(await store.makeSeries(id));
		} catch (err) {
			return fail(res, err, 'turn the playlist into a Series');
		}
	});

	/** POST /admin/courses/:id/playlist: "Make a playlist" from a Series (a draft that follows it) */
	app.post('/admin/courses/:id/playlist', authenticationToken, requireAdmin, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		try {
			return res.status(201).json(await store.makeForSeries(id));
		} catch (err) {
			return fail(res, err, 'make the playlist');
		}
	});

	/** PUT /admin/playlists/:id/articles/:articleId { after_video_id }: its place among the videos (null = at the start) */
	app.put('/admin/playlists/:id/articles/:articleId', authenticationToken, requireAdmin, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		const articleId = idParam(req, res, 'articleId');
		if (articleId == null) return;
		try {
			await store.placeArticle(id, articleId, req.body?.after_video_id ?? null);
			return res.status(204).end();
		} catch (err) {
			return fail(res, err, 'move the article');
		}
	});

	/** DELETE /admin/playlists/:id/articles/:articleId: out of the playlist; the article is kept */
	app.delete('/admin/playlists/:id/articles/:articleId', authenticationToken, requireAdmin, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		const articleId = idParam(req, res, 'articleId');
		if (articleId == null) return;
		try {
			await store.unlinkArticle(id, articleId);
			return res.status(204).end();
		} catch (err) {
			return fail(res, err, 'take the article out of the playlist');
		}
	});

	app.put('/admin/playlist-videos/:id', authenticationToken, requireAdmin, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		try {
			return res.status(200).json(await store.updateVideo(id, req.body || {}));
		} catch (err) {
			return fail(res, err, 'update video');
		}
	});

	app.delete('/admin/playlist-videos/:id', authenticationToken, requireAdmin, async (req, res) => {
		const id = idParam(req, res);
		if (id == null) return;
		try {
			await store.deleteVideo(id);
			return res.status(204).end();
		} catch (err) {
			return fail(res, err, 'delete video');
		}
	});

	/** PUT /admin/playlist-featured { video_id | null } — the dashboard's featured video */
	app.put('/admin/playlist-featured', authenticationToken, requireAdmin, async (req, res) => {
		const raw = req.body?.video_id;
		const videoId = raw == null ? null : Number(raw);
		if (videoId !== null && !Number.isInteger(videoId)) {
			return res.status(400).json({ error: 'Invalid video id' });
		}
		try {
			await store.setFeatured(videoId);
			return res.status(204).end();
		} catch (err) {
			return fail(res, err, 'set featured video');
		}
	});
};

module.exports = { playlists_route, handleInviteSignup };
