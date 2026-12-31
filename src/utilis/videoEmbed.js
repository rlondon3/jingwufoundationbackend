/**
 * A video the admin pasted (a page address or an embed code) as a player
 * address the site can show in an iframe, or a video file address for a
 * <video> tag. Only known video players are accepted, so pasted embed code
 * can never put another site's page or a script on ours.
 *
 * Returns { src, kind: 'iframe' | 'file' } or null when it isn't a video we
 * know how to show.
 */
const PLAYER_HOSTS = new Set([
	'www.youtube.com',
	'www.youtube-nocookie.com',
	'player.vimeo.com',
	'player.bilibili.com',
	'player.cloudinary.com',
]);

const fromIframe = (raw) => {
	const m = /<iframe[^>]*\ssrc\s*=\s*["']([^"']+)["']/i.exec(raw);
	return m ? m[1] : null;
};

const parse = (raw) => {
	try {
		return new URL(raw.startsWith('//') ? `https:${raw}` : raw);
	} catch {
		return null;
	}
};

const videoEmbed = (input) => {
	const raw = String(input ?? '').trim();
	if (!raw || raw.length > 4000) return null;
	const url = parse(/<iframe/i.test(raw) ? fromIframe(raw) || '' : raw);
	if (!url) return null;
	url.protocol = 'https:';
	const host = url.hostname.toLowerCase();

	// YouTube page addresses
	if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(host)) {
		const id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:shorts|live|embed)\/([\w-]{6,})/.exec(url.pathname)?.[1];
		return id && /^[\w-]{6,}$/.test(id) ? { src: `https://www.youtube.com/embed/${id}`, kind: 'iframe' } : null;
	}
	if (host === 'youtu.be') {
		const id = url.pathname.slice(1).split('/')[0];
		return /^[\w-]{6,}$/.test(id) ? { src: `https://www.youtube.com/embed/${id}`, kind: 'iframe' } : null;
	}
	// Vimeo page address
	if (host === 'vimeo.com' || host === 'www.vimeo.com') {
		const id = /^\/(\d+)/.exec(url.pathname)?.[1];
		return id ? { src: `https://player.vimeo.com/video/${id}`, kind: 'iframe' } : null;
	}
	// Bilibili page address
	if (host === 'www.bilibili.com' || host === 'bilibili.com' || host === 'm.bilibili.com') {
		const bvid = /\/video\/(BV[\w]+)/.exec(url.pathname)?.[1];
		return bvid ? { src: `https://player.bilibili.com/player.html?bvid=${bvid}&autoplay=0`, kind: 'iframe' } : null;
	}
	// A video file on the site's own Cloudinary account
	if (host === 'res.cloudinary.com') {
		const cloud = process.env.CLOUDINARY_CLOUD_NAME;
		const [, account, type] = url.pathname.split('/');
		return cloud && account === cloud && type === 'video' ? { src: url.origin + url.pathname, kind: 'file' } : null;
	}
	if (PLAYER_HOSTS.has(host)) {
		if (host === 'player.bilibili.com') url.searchParams.set('autoplay', '0');
		return { src: url.toString(), kind: 'iframe' };
	}
	return null;
};

module.exports = { videoEmbed };
