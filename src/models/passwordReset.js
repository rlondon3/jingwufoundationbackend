require('dotenv').config();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const Joi = require('joi');

const { SALT_ROUNDS, PEPPER } = process.env;

class PasswordResetStore {
	constructor(pool) {
		this.pool = pool;
	}

	async createResetRequest(email, securityAnswers) {
		try {
			// First verify user exists
			const userSql = 'SELECT * FROM users WHERE email = $1';
			const userRes = await this.pool.query(userSql, [email]);

			if (userRes.rows.length === 0) {
				return { success: false, message: 'User not found' };
			}

			const user = userRes.rows[0];

			// Check if user account is active
			if (user.is_active === false) {
				return { success: false, message: 'Account is deactivated. Please contact support.' };
			}

			// Verify security answers using existing user data
			const isValid = this.verifySecurityAnswers(user, securityAnswers);

			if (!isValid) {
				return { success: false, message: 'Security verification failed' };
			}

			// Generate temporary password
			const tempPassword = this.generateTempPassword();
			const hashedTempPassword = bcrypt.hashSync(
				tempPassword + `${PEPPER}`,
				parseInt(`${SALT_ROUNDS}`)
			);

			// Create reset request record
			const resetSql = `
				INSERT INTO password_reset_requests (user_id, temp_password_hash, expires_at, is_used) 
				VALUES ($1, $2, $3, $4) 
				ON CONFLICT (user_id) 
				DO UPDATE SET 
					temp_password_hash = $2, 
					expires_at = $3, 
					is_used = $4, 
					created_at = CURRENT_TIMESTAMP
				RETURNING *
			`;

			// Temp password expires in 30 minutes
			const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

			const resetRes = await this.pool.query(resetSql, [
				user.id,
				hashedTempPassword,
				expiresAt,
				false,
			]);


			return {
				success: true,
				tempPassword: tempPassword,
				user: {
					id: user.id,
					email: user.email,
					username: user.username,
					name: user.name,
				},
				expiresAt: expiresAt,
			};
		} catch (error) {
			throw new Error(`Could not create reset request: ${error}`);
		}
	}

	async authenticateWithTempPassword(username, tempPassword) {
		try {
			const sql = `
				SELECT 
					u.*,
					prr.temp_password_hash,
					prr.expires_at,
					prr.is_used
				FROM users u
				JOIN password_reset_requests prr ON u.id = prr.user_id
				WHERE u.username = $1 AND u.is_active = true AND prr.is_used = false AND prr.expires_at > CURRENT_TIMESTAMP
			`;

			const res = await this.pool.query(sql, [username]);

			if (res.rows.length === 0) {
				return null;
			}

			const user = res.rows[0];

			// Verify temp password
			const isValidTemp = bcrypt.compareSync(
				tempPassword + `${PEPPER}`,
				user.temp_password_hash
			);

			if (!isValidTemp) {
				return null;
			}

			// Mark temp password as used
			const updateSql =
				'UPDATE password_reset_requests SET is_used = true WHERE user_id = $1';
			await this.pool.query(updateSql, [user.id]);


			return {
				id: user.id,
				name: user.name,
				email: user.email,
				username: user.username,
				is_admin: user.is_admin,
				requiresPasswordChange: true,
			};
		} catch (error) {
			throw new Error(`Could not authenticate with temp password: ${error}`);
		}
	}

	async setNewPassword(userId, newPassword) {
		try {
			const hash = bcrypt.hashSync(
				newPassword + `${PEPPER}`,
				parseInt(`${SALT_ROUNDS}`)
			);


			// Update user password
			const updateUserSql = `
				UPDATE users SET 
					password = $1, 
					updated_at = CURRENT_TIMESTAMP 
				WHERE id = $2 
				RETURNING id, name, email, username, is_admin
			`;

			const userRes = await this.pool.query(updateUserSql, [hash, userId]);

			// Clean up any existing reset requests for this user
			const cleanupSql =
				'DELETE FROM password_reset_requests WHERE user_id = $1';
			await this.pool.query(cleanupSql, [userId]);


			return userRes.rows[0];
		} catch (error) {
			throw new Error(`Could not set new password: ${error}`);
		}
	}

	async cleanupExpiredRequests() {
		try {
			const sql =
				'DELETE FROM password_reset_requests WHERE expires_at < CURRENT_TIMESTAMP OR is_used = true';
			const res = await this.pool.query(sql);
			return res.rowCount;
		} catch (error) {
			throw new Error(`Could not cleanup expired requests: ${error}`);
		}
	}

	async getResetRequest(userId) {
		try {
			const sql = `
				SELECT * FROM password_reset_requests 
				WHERE user_id = $1 AND is_used = false AND expires_at > CURRENT_TIMESTAMP
			`;

			const res = await this.pool.query(sql, [userId]);

			return res.rows[0] || null;
		} catch (error) {
			throw new Error(`Could not get reset request: ${error}`);
		}
	}

	verifySecurityAnswers(user, securityAnswers) {
		try {
			// Normalize answers for comparison (lowercase, trim spaces)
			const normalize = (str) => str.toString().toLowerCase().trim();

			// Check username (case-insensitive)
			if (normalize(securityAnswers.username) !== normalize(user.username)) {
				return false;
			}

			// Check city (case-insensitive)
			if (normalize(securityAnswers.city) !== normalize(user.city)) {
				return false;
			}

			// Check country (case-insensitive)
			if (normalize(securityAnswers.country) !== normalize(user.country)) {
				return false;
			}

			return true;
		} catch (error) {
			console.error('Security verification error:', error);
			return false;
		}
	}

	async getSecurityQuestions(email) {
		try {
			const sql = 'SELECT username, city, country, is_active FROM users WHERE email = $1';
			const res = await this.pool.query(sql, [email]);

			if (res.rows.length === 0) {
				// Return generic questions to avoid user enumeration
				return {
					questions: [
						'What is your username?',
						'What city are you in?',
						'What country are you in?',
					],
					found: false,
				};
			}

			const user = res.rows[0];

			// Check if user account is active
			if (user.is_active === false) {
				// Return generic questions to avoid revealing account status
				return {
					questions: [
						'What is your username?',
						'What city are you in?',
						'What country are you in?',
					],
					found: false,
				};
			}
			return {
				questions: [
					'What is your username?',
					'What city are you in?',
					'What country are you in?',
				],
				hints: {
					username: `Starts with "${user.username.charAt(0)}..." (${
						user.username.length
					} characters)`,
					city: `Starts with "${user.city.charAt(0)}..." (${
						user.city.length
					} characters)`,
					country: `Starts with "${user.country.charAt(0)}..." (${
						user.country.length
					} characters)`,
				},
				found: true,
			};
		} catch (error) {
			throw new Error(`Could not get security questions: ${error}`);
		}
	}
	generateTempPassword() {
		// Generate a secure temporary password
		const chars =
			'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%';
		let tempPassword = '';

		for (let i = 0; i < 12; i++) {
			tempPassword += chars.charAt(Math.floor(Math.random() * chars.length));
		}

		return tempPassword;
	}
}

function handlePasswordResetErrors(data) {
	const resetSchema = Joi.object({
		email: Joi.string().email().required(),
		securityAnswers: Joi.object({
			username: Joi.string().required().min(1).max(50),
			city: Joi.string().required().min(1).max(100),
			country: Joi.string().required().min(1).max(100),
		}).required(),
	});

	return resetSchema.validate(data);
}

function handleNewPasswordErrors(data) {
	const passwordSchema = Joi.object({
		newPassword: Joi.string()
			.required()
			.pattern(
				/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/
			)
			.message(
				'Password must be at least 8 characters long, contain one uppercase letter, one lowercase letter, one number, and one special character'
			),
		confirmPassword: Joi.string()
			.required()
			.valid(Joi.ref('newPassword'))
			.message('Passwords must match'),
	});

	return passwordSchema.validate(data);
}

module.exports = {
	PasswordResetStore,
	handlePasswordResetErrors,
	handleNewPasswordErrors,
};
