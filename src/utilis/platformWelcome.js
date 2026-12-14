// utilis/platformWelcome.js
const { sendMail, isConfigured } = require('./mailer');
const { escapeHtml, COLORS, FONT, SANS, LOGO_URL } = require('./newsletterTemplate');
const { claimLaunchCode, releaseLaunchCode } = require('./courseLaunchCode');
const { giftKey } = require('./newsletterGift');

/**
 * Welcome email for a new platform account. Includes the launch code of each
 * Coming soon course whose code is switched on for platform sign-ups (in
 * Coupon Management), claimed per inbox like the newsletter's.
 */

const SITE_URL = () => (process.env.FRONTEND_URL || 'https://www.jingwupai.org').replace(/\/$/, '');
const courseUrl = (courseId) => `${SITE_URL()}/courses/${encodeURIComponent(courseId)}`;

/** Coming soon courses (not series) whose launch code is on for platform sign-ups */
const upcomingCoursesWithCodes = async (pool) => {
	const res = await pool.query(
		`SELECT c.id FROM courses c
		 JOIN course_launch_codes k ON k.course_id = c.id
		 WHERE c.coming_soon AND NOT c.is_series AND k.send_to_platform
		 ORDER BY c.updated_at DESC NULLS LAST, c.id DESC`
	);
	return res.rows.map((r) => r.id);
};

const renderPlatformWelcome = ({ name, launches = [] }) => {
	const heading = 'Welcome to Jing Wu Method Online';
	const greeting = name ? `Hello ${name},` : 'Hello,';
	const intro =
		'Your account is ready. Sign in any time to explore the courses, series and resources of the Jing Wu Foundation.';
	const codeIntro = (l) =>
		`As a welcome gift, here is your code for ${l.discount ? `${l.discount} ` : ''}${l.title}:`;
	const codeAfter = 'Enter it at checkout when the course opens.';

	const p = (html) =>
		`<p style="margin:0 0 18px;font-family:${FONT};font-size:17px;line-height:1.65;color:${COLORS.text};">${html}</p>`;
	const codeBox = (value) =>
		`<div style="margin:0 0 22px;padding:16px;border:2px dashed ${COLORS.accent};border-radius:8px;text-align:center;font-family:'Courier New',monospace;font-size:24px;letter-spacing:.08em;color:${COLORS.heading};">${escapeHtml(value)}</div>`;
	const button = (href, label) =>
		`<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;"><tr><td style="border-radius:6px;background:${COLORS.button};">
        <a href="${escapeHtml(href)}" style="display:inline-block;padding:13px 26px;font-family:${SANS};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;">${label}</a>
      </td></tr></table>`;

	const launchBlocks = launches
		.map(
			(l) => `${p(`As a welcome gift, here is your code for ${l.discount ? `${escapeHtml(l.discount)} ` : ''}<strong>${escapeHtml(l.title)}</strong>:`)}
      ${codeBox(l.code)}
      ${p(codeAfter)}
      ${button(courseUrl(l.courseId), 'See the course')}`
		)
		.join('');

	const html = `<!DOCTYPE html>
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
      ${p(escapeHtml(greeting))}
      ${p(escapeHtml(intro))}
      ${button(`${SITE_URL()}/app`, 'Go to your dashboard')}
      ${launchBlocks}
    </td></tr>
  </table>
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">
    <tr><td align="center" style="padding:22px 24px;font-family:${SANS};font-size:12px;line-height:1.6;color:${COLORS.muted};">
      You're receiving this because you created an account at jingwupai.org.<br>
      <a href="https://jingwupai.org" style="color:${COLORS.muted};text-decoration:underline;">jingwupai.org</a>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;

	const text = [
		heading,
		'',
		greeting,
		'',
		intro,
		`Go to your dashboard: ${SITE_URL()}/app`,
		'',
		...launches.flatMap((l) => [
			codeIntro(l),
			'',
			`    ${l.code}`,
			'',
			codeAfter,
			`See the course: ${courseUrl(l.courseId)}`,
			'',
		]),
		'---',
		"You're receiving this because you created an account at jingwupai.org.",
	].join('\n');

	const subject = launches.length
		? `Welcome to Jing Wu Method Online: your code for ${launches[0].title}`
		: 'Welcome to Jing Wu Method Online';

	return { subject, html, text };
};

/**
 * Send the welcome to a new account. Never throws: a failed email must not
 * affect the sign-up. A claimed launch code is released if sending fails,
 * so it can go out again later.
 */
const sendPlatformWelcome = async (pool, user) => {
	if (!user?.email || user.is_admin) return;
	if (!isConfigured()) {
		console.log('Platform welcome skipped: email is not configured');
		return;
	}
	const key = giftKey(user.email);
	const launches = [];
	try {
		for (const courseId of await upcomingCoursesWithCodes(pool)) {
			const launch = await claimLaunchCode(pool, `course-${courseId}`, key, 'platform');
			if (launch) launches.push(launch);
		}
		const { subject, html, text } = renderPlatformWelcome({ name: user.name, launches });
		await sendMail({ to: user.email, subject, html, text });
		console.log(`Platform welcome sent to user ${user.id}${launches.length ? ` with ${launches.length} launch code(s)` : ''}`);
	} catch (error) {
		console.error(`Platform welcome failed for user ${user.id}:`, error.message);
		for (const l of launches) {
			await releaseLaunchCode(pool, l.courseId, key).catch(() => {});
		}
	}
};

module.exports = { sendPlatformWelcome, renderPlatformWelcome };
