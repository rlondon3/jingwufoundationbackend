const bcrypt = require('bcryptjs');
const crypto = require('crypto');

/**
 * Public fields of a stage (never the syllabus text or code hash). A public
 * stage linked to a syllabus links to it: the class syllabus page when a
 * published class shares it, else the stage's own page (/curriculum/<stage>).
 */
const PUBLIC = `st.stage_key, st.title, st.subtitle, st.description,
	CASE WHEN st.syllabus_id IS NOT NULL AND NOT st.is_protected THEN COALESCE(
		(SELECT '/classes/' || c.id || '/syllabus' FROM classes c
		 WHERE c.syllabus_id = st.syllabus_id AND c.is_published ORDER BY c.id LIMIT 1),
		'/curriculum/' || replace(st.stage_key, '_', '-'))
	ELSE st.link_url END AS link_url,
	st.link_label, st.is_protected,
	(st.syllabus_id IS NOT NULL) AS has_syllabus, (st.code_hash IS NOT NULL) AS has_code, st.display_order`;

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
		const res = await this.pool.query(`SELECT ${PUBLIC} FROM curriculum_stages st ORDER BY st.display_order`);
		return res.rows;
	}

	async adminStages() {
		const res = await this.pool.query(
			`SELECT ${PUBLIC}, st.link_url AS own_link_url, st.syllabus_id, sy.title AS syllabus_title, st.code_set_at, st.updated_at
			 FROM curriculum_stages st LEFT JOIN syllabi sy ON sy.id = st.syllabus_id ORDER BY st.display_order`
		);
		return res.rows;
	}

	async get(key) {
		const res = await this.pool.query(
			`SELECT st.*, sy.content AS syllabus, sy.updated_at AS syllabus_updated_at
			 FROM curriculum_stages st LEFT JOIN syllabi sy ON sy.id = st.syllabus_id WHERE st.stage_key = $1`,
			[key]
		);
		return res.rows[0] || null;
	}

	/** Update the given fields only */
	async update(key, fields) {
		const allowed = ['title', 'subtitle', 'description', 'link_url', 'link_label'];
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

	/**
	 * The stage's linked syllabus: a public stage's for anyone, a protected
	 * one's only with a token for the current code. Null otherwise.
	 */
	async stageSyllabus(key, token) {
		const stage = await this.get(key);
		if (!stage) return null;
		if (stage.is_protected) {
			if (!stage.code_hash || !sameToken(token, accessToken(stage))) return null;
		} else if (!stage.syllabus_id) {
			return null;
		}
		return {
			stage_key: stage.stage_key,
			title: stage.title,
			subtitle: stage.subtitle,
			is_protected: stage.is_protected,
			syllabus: stage.syllabus,
			updated_at: stage.syllabus_updated_at || stage.updated_at,
		};
	}
}

module.exports = { CurriculumStore };
