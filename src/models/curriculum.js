const bcrypt = require('bcryptjs');
const crypto = require('crypto');

/** Public fields of a stage (never the protected syllabus or code hash) */
const PUBLIC = `stage_key, title, subtitle, description, link_url, link_label, is_protected,
	(protected_syllabus IS NOT NULL) AS has_syllabus, (code_hash IS NOT NULL) AS has_code, display_order`;

/**
 * Access token for a protected stage: tied to the current code, so setting a
 * new code makes every earlier token stop working.
 */
const accessToken = (stage) =>
	crypto
		.createHmac('sha256', process.env.TOKEN_SECRET || 'curriculum')
		.update(`curriculum:${stage.stage_key}:${stage.code_hash}`)
		.digest('base64url');

const sameToken = (a, b) => {
	const x = Buffer.from(String(a || ''));
	const y = Buffer.from(String(b || ''));
	return x.length === y.length && crypto.timingSafeEqual(x, y);
};

class CurriculumStore {
	constructor(pool) {
		this.pool = pool;
	}

	async publicStages() {
		const res = await this.pool.query(`SELECT ${PUBLIC} FROM curriculum_stages ORDER BY display_order`);
		return res.rows;
	}

	async adminStages() {
		const res = await this.pool.query(
			`SELECT ${PUBLIC}, protected_syllabus, code_set_at, updated_at FROM curriculum_stages ORDER BY display_order`
		);
		return res.rows;
	}

	async get(key) {
		const res = await this.pool.query('SELECT * FROM curriculum_stages WHERE stage_key = $1', [key]);
		return res.rows[0] || null;
	}

	/** Update the given fields only */
	async update(key, fields) {
		const allowed = ['title', 'subtitle', 'description', 'link_url', 'link_label', 'protected_syllabus'];
		const sets = [];
		const values = [];
		for (const f of allowed) {
			if (fields[f] !== undefined) {
				values.push(fields[f]);
				sets.push(`${f} = $${values.length}`);
			}
		}
		if (!sets.length) return this.get(key);
		values.push(key);
		const res = await this.pool.query(
			`UPDATE curriculum_stages SET ${sets.join(', ')}, updated_at = NOW() WHERE stage_key = $${values.length} RETURNING stage_key`,
			values
		);
		return res.rows[0] ? this.get(key) : null;
	}

	async setCode(key, code) {
		const hash = await bcrypt.hash(code, 10);
		const res = await this.pool.query(
			`UPDATE curriculum_stages SET code_hash = $1, code_set_at = NOW(), updated_at = NOW()
			 WHERE stage_key = $2 AND is_protected RETURNING stage_key, code_set_at`,
			[hash, key]
		);
		return res.rows[0] || null;
	}

	/** The code is right: return an access token, else null */
	async unlock(key, code) {
		const stage = await this.get(key);
		if (!stage?.is_protected || !stage.code_hash) return null;
		const ok = await bcrypt.compare(String(code), stage.code_hash);
		return ok ? accessToken(stage) : null;
	}

	/** The protected syllabus, if the token matches the current code */
	async protectedSyllabus(key, token) {
		const stage = await this.get(key);
		if (!stage?.is_protected || !stage.code_hash || !sameToken(token, accessToken(stage))) return null;
		return {
			stage_key: stage.stage_key,
			title: stage.title,
			subtitle: stage.subtitle,
			syllabus: stage.protected_syllabus,
			updated_at: stage.updated_at,
		};
	}
}

module.exports = { CurriculumStore };
