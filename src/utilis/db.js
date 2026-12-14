/**
 * Database connection helpers: the one place that borrows and returns pool
 * connections.
 *
 *   Single query:   await pool.query(sql, params)        (pg returns the connection itself)
 *   Several queries on one connection:
 *                   await withClient(pool, async (client) => { ... })
 *   All-or-nothing changes:
 *                   await withTransaction(pool, async (client) => { ... })
 *
 * Never call pool.connect() directly: a connection that isn't released on an
 * error path stays checked out, and a handful of those emptied the pool and
 * took the site down (2026-12-14).
 */

/** Run fn with a dedicated connection, always returning it to the pool */
const withClient = async (pool, fn) => {
	const client = await pool.connect();
	try {
		return await fn(client);
	} finally {
		client.release();
	}
};

/**
 * Run fn inside BEGIN/COMMIT on a dedicated connection. If fn throws, the
 * transaction is rolled back (nothing half-saved) and the error re-thrown.
 */
const withTransaction = async (pool, fn) =>
	withClient(pool, async (client) => {
		await client.query('BEGIN');
		try {
			const result = await fn(client);
			await client.query('COMMIT');
			return result;
		} catch (error) {
			await client.query('ROLLBACK').catch(() => {});
			throw error;
		}
	});

module.exports = { withClient, withTransaction };
