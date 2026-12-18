const { PeopleStore } = require('../models/people');
const { authenticationToken, requireAdmin } = require('../middleware/auth');

/**
 * Admin: everyone with an email, one row per person (see models/people.js)
 * GET /admin/people
 */
const people_route = (app) => {
	app.get('/admin/people', authenticationToken, requireAdmin, async (req, res) => {
		try {
			res.json(await new PeopleStore(req.app.locals.pool).list());
		} catch (error) {
			console.error('People list error:', error);
			res.status(500).json({ error: 'Failed to load people' });
		}
	});
};

module.exports = { people_route };
