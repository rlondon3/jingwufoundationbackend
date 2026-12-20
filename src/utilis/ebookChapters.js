const { parse } = require('node-html-parser');

/**
 * Splits an ebook's HTML into chapters and cuts it after the first `keep`.
 *
 * Chapters are the elements marked class="chapter" (how the ebooks are
 * written: <div class="page chapter">). Books without them fall back to
 * <h1> headings, or <h2> if there is at most one <h1>. The cover, contents
 * and anything before the first chapter stay; everything from the first
 * chapter not kept is removed (the back cover too).
 *
 * Returns { titles: [chapter titles], html: styles + the part kept }.
 */
const headingText = (el) => (el.querySelector('h1, h2, h3')?.text || el.text || '').replace(/\s+/g, ' ').trim().slice(0, 120);

const splitEbook = (content, keep = Infinity) => {
	const root = parse(content || '', { comment: false, blockTextElements: { script: false, noscript: false, style: true, pre: true } });
	const styles = root
		.querySelectorAll('style')
		.map((s) => s.toString())
		.join('\n');
	root.querySelectorAll('style, script, title, meta, link').forEach((el) => el.remove());
	const body = root.querySelector('body') || root;

	const marked = body.querySelectorAll('.chapter');
	if (marked.length) {
		const titles = marked.map(headingText);
		if (keep < marked.length) {
			const first = marked[keep];
			// Remove the first chapter not kept and everything after it in document order
			let node = first;
			while (node && node !== body) {
				const parent = node.parentNode;
				const siblings = parent.childNodes;
				const at = siblings.indexOf(node);
				siblings.slice(at + (node === first ? 0 : 1)).forEach((n) => n.remove());
				node = parent;
			}
		}
		return { titles, html: styles + body.innerHTML.trim() };
	}

	// No chapter marks: split at headings
	const h1 = body.querySelectorAll('h1');
	const tag = h1.length > 1 ? 'h1' : 'h2';
	const heads = body.querySelectorAll(tag);
	if (!heads.length) return { titles: [], html: styles + body.innerHTML.trim() };
	const titles = heads.map((h) => h.text.replace(/\s+/g, ' ').trim().slice(0, 120));
	if (keep < heads.length) {
		let node = heads[keep];
		const first = node;
		while (node && node !== body) {
			const parent = node.parentNode;
			const siblings = parent.childNodes;
			siblings.slice(siblings.indexOf(node) + (node === first ? 0 : 1)).forEach((n) => n.remove());
			node = parent;
		}
	}
	return { titles, html: styles + body.innerHTML.trim() };
};

module.exports = { splitEbook };
