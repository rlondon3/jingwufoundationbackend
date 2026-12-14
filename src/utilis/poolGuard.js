/**
 * Safety net for leaked database connections.
 *
 * Much older code does `const client = await pool.connect()` and only calls
 * `client.release()` on the success path, so an error leaks the connection.
 * With 20 connections, a handful of such errors left the pool empty and every
 * request timed out (2026-12-14). This returns any connection held longer
 * than HOLD_LIMIT_MS to the pool (destroying it) and logs where it was taken,
 * so a leak costs one connection for a minute instead of taking the site down.
 */
const HOLD_LIMIT_MS = 60 * 1000;

const guardPool = (pool, { holdLimitMs = HOLD_LIMIT_MS, checkEveryMs = 15 * 1000 } = {}) => {
	const held = new Map(); // client -> { since, stack }
	const connect = pool.connect.bind(pool);

	pool.connect = async (...args) => {
		if (args.length) return connect(...args); // callback style: leave as is
		const stack = new Error('connection taken here').stack;
		const client = await connect();
		held.set(client, { since: Date.now(), stack });
		// pg-pool sets a fresh client.release on every checkout; wrap this one
		const realRelease = client.release;
		let released = false;
		client.release = (err) => {
			if (released) return; // already returned (or reclaimed below): don't throw
			released = true;
			held.delete(client);
			return realRelease.call(client, err);
		};
		return client;
	};

	const timer = setInterval(() => {
		const now = Date.now();
		for (const [client, { since, stack }] of held) {
			if (now - since < holdLimitMs) continue;
			console.error(
				`DB connection held ${Math.round((now - since) / 1000)}s without release: reclaiming it.`,
				stack.split('\n').slice(2, 7).join('\n')
			);
			client.release(new Error('Reclaimed leaked connection'));
		}
	}, checkEveryMs);
	timer.unref();

	return { heldCount: () => held.size, stop: () => clearInterval(timer) };
};

module.exports = { guardPool };
