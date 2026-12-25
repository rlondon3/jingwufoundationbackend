const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const CODE_KEY = 'disciples_code_hash';
const CODE_SET_KEY = 'disciples_code_set_at';

/** A player address from res.cloudinary.com is a video file, anything else an iframe player */
const videoKind = (src) => (src ? (src.startsWith('https://res.cloudinary.com/') ? 'file' : 'iframe') : null);

const DISCIPLE = `id, name, chinese_name, pinyin, focus, photo_url, bio, video_input, video_src, display_order, rank`;
const ITEM = `id, kind, title, body, url, video_src, file_name, created_at, updated_at`;

const withKind = (row) => (row ? { ...row, video_kind: videoKind(row.video_src) } : row);

/**
 * Access token for the disciples' page: tied to the current code, so setting a
 * new code makes every earlier token stop working.
 */
const accessToken = (hash) =>
	crypto.createHmac('sha256', process.env.TOKEN_SECRET).update(`disciples:${hash}`).digest('base64url');

const sameToken = (a, b) => {
	const x = Buffer.from(String(a || ''));
	const y = Buffer.from(String(b || ''));
	return x.length === y.length && crypto.timingSafeEqual(x, y);
};

class DiscipleStore {
	constructor(pool) {
		this.pool = pool;
	}

	// ---- Disciples (the 6th generation on /lineage) ----

	async list() {
		const res = await this.pool.query(`SELECT ${DISCIPLE} FROM disciples ORDER BY display_order, id`);
		return res.rows.map(withKind);
	}

	async create(d) {
		const res = await this.pool.query(
			`INSERT INTO disciples (name, chinese_name, pinyin, focus, photo_url, bio, video_input, video_src, rank, display_order)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, (SELECT COALESCE(MAX(display_order), 0) + 1 FROM disciples))
			 RETURNING ${DISCIPLE}`,
			[d.name, d.chinese_name, d.pinyin, d.focus, d.photo_url, d.bio, d.video_input, d.video_src, d.rank]
		);
		return withKind(res.rows[0]);
	}

	async update(id, d) {
		const res = await this.pool.query(
			`UPDATE disciples SET name = $2, chinese_name = $3, pinyin = $4, focus = $5, photo_url = $6, bio = $7,
				video_input = $8, video_src = $9, rank = $10, updated_at = NOW()
			 WHERE id = $1 RETURNING ${DISCIPLE}`,
			[id, d.name, d.chinese_name, d.pinyin, d.focus, d.photo_url, d.bio, d.video_input, d.video_src, d.rank]
		);
		return withKind(res.rows[0]) || null;
	}

	async remove(id) {
		const res = await this.pool.query('DELETE FROM disciples WHERE id = $1', [id]);
		return res.rowCount > 0;
	}

	/** ids in their new order; every disciple must be listed once */
	async reorder(ids) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			const all = (await client.query('SELECT id FROM disciples')).rows.map((r) => r.id);
			if (all.length !== ids.length || !all.every((id) => ids.includes(id))) {
				await client.query('ROLLBACK');
				return false;
			}
			for (let i = 0; i < ids.length; i++) {
				await client.query('UPDATE disciples SET display_order = $1 WHERE id = $2', [i + 1, ids[i]]);
			}
			await client.query('COMMIT');
			return true;
		} catch (err) {
			await client.query('ROLLBACK').catch(() => {});
			throw err;
		} finally {
			client.release();
		}
	}

	// ---- What's shared on the disciples' page ----

	async items() {
		const res = await this.pool.query(`SELECT ${ITEM} FROM disciple_items ORDER BY created_at DESC, id DESC`);
		return res.rows.map(withKind);
	}

	async createItem(i) {
		const res = await this.pool.query(
			`INSERT INTO disciple_items (kind, title, body, url, video_src, file_name) VALUES ($1, $2, $3, $4, $5, $6)
			 RETURNING ${ITEM}`,
			[i.kind, i.title, i.body, i.url, i.video_src, i.file_name]
		);
		return withKind(res.rows[0]);
	}

	async updateItem(id, i) {
		const res = await this.pool.query(
			`UPDATE disciple_items SET kind = $2, title = $3, body = $4, url = $5, video_src = $6, file_name = $7, updated_at = NOW()
			 WHERE id = $1 RETURNING ${ITEM}`,
			[id, i.kind, i.title, i.body, i.url, i.video_src, i.file_name]
		);
		return withKind(res.rows[0]) || null;
	}

	async removeItem(id) {
		const res = await this.pool.query('DELETE FROM disciple_items WHERE id = $1', [id]);
		return res.rowCount > 0;
	}

	/** The focus tracks' syllabi (the protected curriculum stages that have one) */
	async syllabi() {
		const res = await this.pool.query(
			`SELECT st.stage_key, st.title, st.subtitle, sy.content AS syllabus,
				COALESCE(sy.updated_at, st.updated_at) AS updated_at
			 FROM curriculum_stages st JOIN syllabi sy ON sy.id = st.syllabus_id
			 WHERE st.is_protected ORDER BY st.display_order`
		);
		return res.rows;
	}

	// ---- The one code for the page ----

	async setting(key) {
		const r = await this.pool.query('SELECT setting_value FROM system_settings WHERE setting_key = $1', [key]);
		return r.rows[0]?.setting_value ?? null;
	}

	async codeSetAt() {
		return this.setting(CODE_SET_KEY);
	}

	async setCode(code) {
		const hash = await bcrypt.hash(code, 10);
		const at = new Date().toISOString();
		for (const [key, value, description] of [
			[CODE_KEY, hash, "Hash of the disciples' page code"],
			[CODE_SET_KEY, at, "When the disciples' page code was set"],
		]) {
			await this.pool.query(
				`INSERT INTO system_settings (setting_key, setting_value, description) VALUES ($1, $2, $3)
				 ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = CURRENT_TIMESTAMP`,
				[key, value, description]
			);
		}
		return { code_set_at: at };
	}

	/** A token for the right code, else null */
	async unlock(code) {
		const hash = await this.setting(CODE_KEY);
		if (!hash || !(await bcrypt.compare(String(code), hash))) return null;
		return accessToken(hash);
	}

	async tokenValid(token) {
		const hash = await this.setting(CODE_KEY);
		return Boolean(hash && sameToken(token, accessToken(hash)));
	}
}

module.exports = { DiscipleStore };
