const { escapeHtml, COLORS, FONT, SANS, LOGO_URL } = require('./newsletterTemplate');

/** Emails for playlist invites: confirm your email, and "your friend joined" */

const SITE_URL = () => (process.env.FRONTEND_URL || 'https://www.jingwupai.org').replace(/\/$/, '');

const p = (html) =>
	`<p style="margin:0 0 18px;font-family:${FONT};font-size:17px;line-height:1.65;color:${COLORS.text};">${html}</p>`;

const button = (href, label) =>
	`<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;"><tr><td style="border-radius:6px;background:${COLORS.button};">
    <a href="${escapeHtml(href)}" style="display:inline-block;padding:13px 26px;font-family:${SANS};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;">${escapeHtml(label)}</a>
  </td></tr></table>`;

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

/** To a friend who signed up through an invite: confirm your email to unlock the playlist */
const renderConfirmEmail = ({ name, token, playlistTitle }) => {
	const url = `${SITE_URL()}/app/verify-email?token=${encodeURIComponent(token)}`;
	const heading = 'Confirm your email';
	const first = String(name || '').split(' ')[0];
	const unlockLine = playlistTitle
		? `Confirm your email to unlock the full <strong>${escapeHtml(playlistTitle)}</strong> series, for you and for the friend who invited you.`
		: 'Confirm your email to finish setting up your account.';
	const html = layout(
		heading,
		`${p(`${first ? `Hi ${escapeHtml(first)}, w` : 'W'}elcome to Jing Wu Pai E-Learning.`)}
     ${p(unlockLine)}
     ${button(url, 'Confirm my email')}
     ${p(`<span style="font-size:14px;color:${COLORS.muted};">The link works for 7 days. If you didn't create an account, you can ignore this email.</span>`)}`,
		"You're receiving this because an account was created with this address at jingwupai.org."
	);
	const text = [
		heading,
		'',
		`${first ? `Hi ${first}, w` : 'W'}elcome to Jing Wu Pai E-Learning.`,
		'',
		playlistTitle
			? `Confirm your email to unlock the full ${playlistTitle} series, for you and for the friend who invited you.`
			: 'Confirm your email to finish setting up your account.',
		'',
		`Confirm my email: ${url}`,
		'',
		"The link works for 7 days. If you didn't create an account, you can ignore this email.",
	].join('\n');
	return { subject: playlistTitle ? `Confirm your email to unlock ${playlistTitle}` : 'Confirm your email', html, text };
};

/** To the student who sent the invite: your friend joined, the playlist is unlocked */
const renderUnlockedEmail = ({ name, playlistTitle }) => {
	const url = `${SITE_URL()}/app`;
	const heading = `${playlistTitle} is unlocked`;
	const first = String(name || '').split(' ')[0];
	const html = layout(
		heading,
		`${p(`${first ? `Hi ${escapeHtml(first)}, y` : 'Y'}our friend joined Jing Wu Pai E-Learning through your invite.`)}
     ${p(`Every video in <strong>${escapeHtml(playlistTitle)}</strong> is now unlocked for you both.`)}
     ${button(url, 'Watch the series')}`,
		"You're receiving this because you invited a friend at jingwupai.org."
	);
	const text = [
		heading,
		'',
		`${first ? `Hi ${first}, y` : 'Y'}our friend joined Jing Wu Pai E-Learning through your invite.`,
		'',
		`Every video in ${playlistTitle} is now unlocked for you both.`,
		'',
		`Watch the series: ${url}`,
	].join('\n');
	return { subject: heading, html, text };
};

module.exports = { renderConfirmEmail, renderUnlockedEmail };
