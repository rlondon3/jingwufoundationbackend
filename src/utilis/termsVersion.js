/**
 * The Terms of Service version members must have accepted. 2.0 adds the
 * Feedback section (effective 2027-01-01). CURRENT_TOS_VERSION, if set,
 * overrides it (it is not set on Railway).
 */
const CURRENT_TERMS_VERSION = () => process.env.CURRENT_TOS_VERSION || '2.0';
const TERMS_EFFECTIVE_DATE = '2027-01-01';

module.exports = { CURRENT_TERMS_VERSION, TERMS_EFFECTIVE_DATE };
