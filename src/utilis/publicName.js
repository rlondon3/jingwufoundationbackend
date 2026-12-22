/**
 * Names and attribution for published feedback. Members type their first and
 * last name, art and years; the public name ("Rich M.") and the attribution
 * line ("Rich M., Taijiquan, 25 years") are derived when shown, so they follow
 * profile edits. Entries are checked, never silently changed (only the spaces
 * around them are trimmed).
 */

// Letters (any script, with accents), spaces, hyphens and apostrophes
const NAME = /^[\p{L}\p{M}](?:[\p{L}\p{M} '’-]*[\p{L}\p{M}])?$/u;
const URLISH = /(https?:\/\/|www\.|\.[a-z]{2,}(\/|\b))/i;

const MAX_YEARS = 80;

/** Error message for a first or last name, or null when it is fine */
const nameError = (value, label) => {
	const v = typeof value === 'string' ? value.trim() : '';
	if (!v) return `Please enter your ${label}.`;
	if ([...v].length < 2 || [...v].length > 40) return `Your ${label} must be 2 to 40 characters.`;
	if (/\d/.test(v)) return `Your ${label} can't contain numbers.`;
	if (URLISH.test(v)) return `Your ${label} can't be a web address.`;
	if (!NAME.test(v)) return `Your ${label} can only use letters, spaces, hyphens and apostrophes.`;
	return null;
};

const artError = (value) => {
	const v = typeof value === 'string' ? value.trim() : '';
	if ([...v].length < 2 || [...v].length > 120) return 'Please enter the art or arts you practice (2 to 120 characters).';
	if (URLISH.test(v) || /[<>]/.test(v)) return "The art you practice can't contain a web address or < >.";
	return null;
};

const yearsError = (value) => {
	const n = typeof value === 'number' ? value : Number(String(value ?? '').trim());
	if (String(value ?? '').trim() === '' || !Number.isInteger(n) || n < 0 || n > MAX_YEARS) {
		return `Years of training must be a whole number from 0 to ${MAX_YEARS}.`;
	}
	return null;
};

/** First problem with the four fields, or null */
const profileError = ({ first_name, last_name, art, years }) =>
	nameError(first_name, 'first name') || nameError(last_name, 'last name') || artError(art) || yearsError(years);

/** "Rich M." */
const publicName = (first, last) => {
	const f = String(first || '').trim();
	const initial = [...String(last || '').trim()][0];
	if (!f) return null;
	return initial ? `${f} ${initial.toLocaleUpperCase()}.` : f;
};

/** "Rich M., Taijiquan, 25 years" (null until the profile is complete) */
const attributionLine = (u) => {
	const name = publicName(u.first_name, u.last_name);
	const art = String(u.martial_art || '').trim();
	if (!name || !art || u.experience === null || u.experience === undefined) return null;
	const years = Number(u.experience);
	return `${name}, ${art}, ${years} ${years === 1 ? 'year' : 'years'}`;
};

/** The profile is complete and the current Terms and feedback consent are accepted */
const profileComplete = (u, termsVersion) =>
	!profileError({ first_name: u.first_name, last_name: u.last_name, art: u.martial_art, years: u.experience }) &&
	u.feedback_consent === true &&
	u.terms_version === termsVersion;

module.exports = { nameError, artError, yearsError, profileError, publicName, attributionLine, profileComplete, MAX_YEARS };
