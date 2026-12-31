// utilis/richText.js
const sanitizeHtml = require('sanitize-html');

/**
 * Formatted text written in the site's text editor (syllabi), shown to the
 * public. Keeps what the editor makes (headings, lists, links, quotes,
 * dividers, video embeds) and drops everything else, including scripts,
 * styles and event handlers.
 */
const VIDEO_HOSTS = ['www.youtube.com', 'youtube.com', 'www.youtube-nocookie.com', 'player.vimeo.com'];

const OPTIONS = {
	allowedTags: [
		'p', 'br', 'h2', 'h3', 'h4', 'strong', 'b', 'em', 'i', 'u', 's',
		'ul', 'ol', 'li', 'blockquote', 'hr', 'a', 'code', 'pre', 'div', 'iframe',
		'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
	],
	allowedAttributes: {
		a: ['href', 'target', 'rel'],
		ol: ['start'],
		th: ['colspan', 'rowspan'],
		td: ['colspan', 'rowspan'],
		div: ['data-youtube-video', 'data-vimeo-video'],
		iframe: ['src', 'width', 'height', 'allow', 'allowfullscreen', 'frameborder', 'title'],
	},
	allowedSchemes: ['http', 'https', 'mailto', 'tel'],
	allowedSchemesAppliedToAttributes: ['href', 'src'],
	allowProtocolRelative: false,
	// Only video players, over https
	allowedIframeHostnames: VIDEO_HOSTS,
	allowIframeRelativeUrls: false,
	transformTags: {
		// Outside links open in a new tab, safely
		a: (tagName, attribs) => {
			const external = /^https?:\/\//i.test(attribs.href || '');
			return {
				tagName,
				attribs: external
					? { ...attribs, target: '_blank', rel: 'noopener noreferrer' }
					: { href: attribs.href },
			};
		},
	},
	exclusiveFilter: (frame) => frame.tag === 'iframe' && !/^https:\/\//i.test(frame.attribs.src || ''),
};

const cleanRichText = (html) => sanitizeHtml(String(html || ''), OPTIONS).trim();

/** True when cleaned HTML has nothing to show (empty paragraphs, spaces) */
const isEmptyRichText = (html) =>
	!/<(iframe|hr)\b/i.test(html) &&
	!sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} }).replace(/&nbsp;|\s/g, '');

/** Visible characters in cleaned HTML (tags removed, entities and spacing collapsed) */
const richTextLength = (html) =>
	sanitizeHtml(String(html || '').replace(/<\/(p|h[1-6]|li|tr|blockquote)>/gi, ' '), {
		allowedTags: [],
		allowedAttributes: {},
	})
		.replace(/&[a-z#0-9]+;/gi, ' ')
		.replace(/\s+/g, ' ')
		.trim().length;

/**
 * Text members write (feedback answers): basic formatting only. No links,
 * images, embeds, tables or attributes, since admins may publish it.
 * Plain text (no tags) is kept as is; RichContent shows it as paragraphs.
 */
const cleanMemberText = (text) => {
	const t = String(text || '');
	if (!/<[a-z][\s\S]*>/i.test(t)) return t.trim();
	return sanitizeHtml(t, {
		allowedTags: ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'blockquote'],
		allowedAttributes: {},
	}).trim();
};

module.exports = { cleanRichText, isEmptyRichText, richTextLength, cleanMemberText };
