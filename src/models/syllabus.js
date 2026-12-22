const { withTransaction } = require('../utilis/db');

class SyllabusError extends Error {}

/** The classes and curriculum stages a syllabus is linked to, as JSON lists */
const LINKS = `
	COALESCE((SELECT json_agg(json_build_object('id', c.id, 'class_name', c.class_name, 'is_published', c.is_published) ORDER BY c.class_name)
	          FROM classes c WHERE c.syllabus_id = s.id), '[]') AS classes,
	COALESCE((SELECT json_agg(json_build_object('stage_key', st.stage_key, 'title', st.title, 'is_protected', st.is_protected) ORDER BY st.display_order)
	          FROM curriculum_stages st WHERE st.syllabus_id = s.id), '[]') AS stages`;

/**
 * Syllabi (admin > Syllabus): formatted documents, each linked to any number
 * of classes (shown at /classes/:id/syllabus) and curriculum stages. One
 * linked to a focus track (a protected stage) is for disciples only: it opens
 * with the access code, so it can't also be linked anywhere public.
 */
class SyllabusStore {
	constructor(pool) {
		this.pool = pool;
	}

	async list() {
		const res = await this.pool.query(
			`SELECT s.id, s.title, s.created_at, s.updated_at, ${LINKS} FROM syllabi s ORDER BY s.title, s.id`
		);
		return res.rows;
	}

	async get(id) {
		const res = await this.pool.query(`SELECT s.*, ${LINKS} FROM syllabi s WHERE s.id = $1`, [id]);
		return res.rows[0] || null;
	}

	/** Everything a syllabus can be linked to, with what each is linked to now */
	async targets() {
		const [classes, stages] = await Promise.all([
			this.pool.query(
				`SELECT c.id, c.class_name, c.is_published, c.syllabus_id, s.title AS syllabus_title
				 FROM classes c LEFT JOIN syllabi s ON s.id = c.syllabus_id ORDER BY c.class_name, c.id`
			),
			this.pool.query(
				`SELECT st.stage_key, st.title, st.is_protected, st.syllabus_id, s.title AS syllabus_title
				 FROM curriculum_stages st LEFT JOIN syllabi s ON s.id = st.syllabus_id ORDER BY st.display_order`
			),
		]);
		return { classes: classes.rows, stages: stages.rows };
	}

	/** Point exactly these classes and stages at the syllabus (others let go of it) */
	async setLinks(client, id, classIds, stageKeys) {
		if (classIds) {
			const found = await client.query('SELECT id FROM classes WHERE id = ANY($1::int[])', [classIds]);
			if (found.rowCount !== new Set(classIds).size) throw new SyllabusError('One of those classes no longer exists');
		}
		if (stageKeys) {
			const found = await client.query('SELECT stage_key FROM curriculum_stages WHERE stage_key = ANY($1::text[])', [stageKeys]);
			if (found.rowCount !== new Set(stageKeys).size) throw new SyllabusError('One of those curriculum stages does not exist');
		}
		// Disciples only: a focus track's syllabus can't also be public
		const classes = classIds ?? (await client.query('SELECT id FROM classes WHERE syllabus_id = $1', [id])).rows.map((r) => r.id);
		const stages = (
			await client.query('SELECT stage_key, is_protected FROM curriculum_stages WHERE stage_key = ANY($1::text[])', [
				stageKeys ?? (await client.query('SELECT stage_key FROM curriculum_stages WHERE syllabus_id = $1', [id])).rows.map((r) => r.stage_key),
			])
		).rows;
		if (stages.some((s) => s.is_protected) && (classes.length || stages.some((s) => !s.is_protected))) {
			throw new SyllabusError(
				"A focus track's syllabus is for disciples only (it opens with the access code), so it can't also be linked to a class or a public stage."
			);
		}
		if (classIds) {
			await client.query('UPDATE classes SET syllabus_id = NULL WHERE syllabus_id = $1 AND NOT (id = ANY($2::int[]))', [id, classIds]);
			await client.query('UPDATE classes SET syllabus_id = $1 WHERE id = ANY($2::int[])', [id, classIds]);
		}
		if (stageKeys) {
			await client.query(
				'UPDATE curriculum_stages SET syllabus_id = NULL, updated_at = NOW() WHERE syllabus_id = $1 AND NOT (stage_key = ANY($2::text[]))',
				[id, stageKeys]
			);
			await client.query('UPDATE curriculum_stages SET syllabus_id = $1, updated_at = NOW() WHERE stage_key = ANY($2::text[])', [
				id,
				stageKeys,
			]);
		}
	}

	async create({ title, content, class_ids, stage_keys }) {
		const id = await withTransaction(this.pool, async (client) => {
			const row = (await client.query('INSERT INTO syllabi (title, content) VALUES ($1, $2) RETURNING id', [title, content])).rows[0];
			await this.setLinks(client, row.id, class_ids ?? [], stage_keys ?? []);
			return row.id;
		});
		return this.get(id);
	}

	/** Change the given fields only; class_ids / stage_keys replace the links */
	async update(id, { title, content, class_ids, stage_keys }) {
		const found = await withTransaction(this.pool, async (client) => {
			const row = (
				await client.query(
					`UPDATE syllabi SET title = COALESCE($2, title),
					   content = CASE WHEN $3::boolean THEN $4 ELSE content END,
					   updated_at = CASE WHEN $2::text IS NOT NULL OR $3::boolean THEN NOW() ELSE updated_at END
					 WHERE id = $1 RETURNING id`,
					[id, title ?? null, content !== undefined, content ?? null]
				)
			).rows[0];
			if (!row) return false;
			if (class_ids || stage_keys) await this.setLinks(client, id, class_ids, stage_keys);
			return true;
		});
		return found ? this.get(id) : null;
	}

	/** Classes and stages that used it simply have no syllabus afterwards */
	async remove(id) {
		const res = await this.pool.query('DELETE FROM syllabi WHERE id = $1 RETURNING id', [id]);
		return res.rowCount > 0;
	}
}

module.exports = { SyllabusStore, SyllabusError };
