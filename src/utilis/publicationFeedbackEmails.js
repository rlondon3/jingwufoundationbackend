const { escapeHtml, COLORS, FONT, SANS, LOGO_URL } = require('./newsletterTemplate');

/**
 * Reader feedback emails: the invitation (with the questions and a private
 * link) and the thank-you carrying the one-time discount code.
 */

const SITE_URL = () => (process.env.FRONTEND_URL || 'https://www.jingwupai.org').replace(/\/$/, '');
const feedbackUrl = (token) => `${SITE_URL()}/reader-feedback/${encodeURIComponent(token)}`;

const p = (html) =>
	`<p style="margin:0 0 18px;font-family:${FONT};font-size:17px;line-height:1.65;color:${COLORS.text};">${html}</p>`;
const codeBox = (value) =>
	`<div style="margin:0 0 22px;padding:16px;border:2px dashed ${COLORS.accent};border-radius:8px;text-align:center;font-family:'Courier New',monospace;font-size:24px;letter-spacing:.08em;color:${COLORS.heading};">${escapeHtml(value)}</div>`;
const button = (href, label) =>
	`<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;"><tr><td style="border-radius:6px;background:${COLORS.button};">
        <a href="${escapeHtml(href)}" style="display:inline-block;padding:13px 26px;font-family:${SANS};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;">${label}</a>
      </td></tr></table>`;

/** The admin's note: blank lines start paragraphs, line breaks are kept */
const noteHtml = (note) =>
	String(note || '')
		.trim()
		.split(/\n\s*\n/)
		.filter(Boolean)
		.map((para) => p(escapeHtml(para.trim()).replace(/\n/g, '<br>')))
		.join('');

const layout = (heading, body, footer) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(heading)}</title>
</head>
<body style="margin:0;padding:0;background:${COLORS.page};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${COLORS.page};">
<tr><td align="center" style="padding:32px 12px;">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:${COLORS.card};border-radius:10px;overflow:hidden;">
    <tr><td align="center" style="background:${COLORS.header};padding:22px 24px;">
      <img src="${LOGO_URL}" width="56" height="56" alt="Jing Wu Foundation" style="display:block;border:0;margin:0 auto 8px;">
      <div style="font-family:${FONT};font-size:20px;letter-spacing:.04em;color:#ffffff;">Jing Wu Foundation</div>
    </td></tr>
    <tr><td style="padding:36px 40px 18px;">
      <h1 style="margin:0 0 18px;font-family:${FONT};font-size:26px;line-height:1.3;font-weight:normal;color:${COLORS.heading};">${escapeHtml(heading)}</h1>
      ${body}
    </td></tr>
  </table>
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">
    <tr><td align="center" style="padding:22px 24px;font-family:${SANS};font-size:12px;line-height:1.6;color:${COLORS.muted};">
      ${footer}<br>
      <a href="https://jingwupai.org" style="color:${COLORS.muted};text-decoration:underline;">jingwupai.org</a>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;

const SIGN_OFF = 'Raphael Smith (史乐飞)<br>Jing Wu Foundation';
const SIGN_OFF_TEXT = 'Raphael Smith (史乐飞)\nJing Wu Foundation';

/** The invitation: a note from Raphael, the questions, the offer and the link */
const renderFeedbackRequest = ({ title, questions, discountPercent, note, token }) => {
	const url = feedbackUrl(token);
	const heading = `A few questions about ${title}`;
	const list = `<ol style="margin:0 0 22px;padding-left:22px;font-family:${FONT};font-size:17px;line-height:1.65;color:${COLORS.text};">${questions
		.map((q) => `<li style="margin:0 0 6px;">${escapeHtml(q.question_text)}</li>`)
		.join('')}</ol>`;
	const offer = `As a thank-you, when you finish you'll receive a code for <strong>${discountPercent}% off</strong> your next purchase: any ebook or online course.`;

	const body = `
      ${note ? noteHtml(note) : p('Thank you for reading <em>' + escapeHtml(title) + '</em>.')}
      ${p("I'd be grateful if you would answer a few questions about it. Your answers help me write what readers need next, and with your permission some may appear on the book's page.")}
      ${list}
      ${p(offer)}
      ${button(url, 'Answer the questions')}
      ${p(SIGN_OFF)}`;
	const html = layout(heading, body, 'This link is just for you. You received it because you bought this publication from jingwupai.org.');

	const text = [
		heading,
		'',
		note ? String(note).trim() : `Thank you for reading ${title}.`,
		'',
		"I'd be grateful if you would answer a few questions about it. Your answers help me write what readers need next, and with your permission some may appear on the book's page.",
		'',
		...questions.map((q, i) => `${i + 1}. ${q.question_text}`),
		'',
		`As a thank-you, when you finish you'll receive a code for ${discountPercent}% off your next purchase: any ebook or online course.`,
		'',
		`Answer the questions: ${url}`,
		'',
		SIGN_OFF_TEXT,
	].join('\n');

	return { subject: heading, html, text };
};

const formatDate = (date) =>
	new Date(date).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** The thank-you with their code */
const renderFeedbackThanks = ({ title, code, discountPercent, expiresAt }) => {
	const heading = 'Thank you for your answers';
	const site = SITE_URL();
	const body = `
      ${p(`Thank you for taking the time to answer my questions about <em>${escapeHtml(title)}</em>.`)}
      ${p(`Here is your code for <strong>${discountPercent}% off</strong> your next ebook or online course:`)}
      ${codeBox(code)}
      ${p(`Enter it at checkout. It works once, until ${formatDate(expiresAt)}.`)}
      ${button(`${site}/publications`, 'Browse publications')}
      ${p(`Or see the <a href="${escapeHtml(`${site}/classes`)}" style="color:${COLORS.accent};">online courses</a>.`)}
      ${p(SIGN_OFF)}`;
	const html = layout(heading, body, 'You received this because you answered questions about a publication from jingwupai.org.');
	const text = [
		heading,
		'',
		`Thank you for taking the time to answer my questions about ${title}.`,
		'',
		`Here is your code for ${discountPercent}% off your next ebook or online course:`,
		'',
		code,
		'',
		`Enter it at checkout. It works once, until ${formatDate(expiresAt)}.`,
		'',
		`Publications: ${site}/publications`,
		`Online courses: ${site}/classes`,
		'',
		SIGN_OFF_TEXT,
	].join('\n');
	return { subject: `Your ${discountPercent}% code, with thanks`, html, text };
};

module.exports = { renderFeedbackRequest, renderFeedbackThanks, feedbackUrl, layout, p, button, SIGN_OFF, SIGN_OFF_TEXT, SITE_URL };
