require('dotenv').config();
const Joi = require('joi');

/**
 * MessageStore handles all messaging operations
 * Manages conversations, threaded messages, and read status tracking
 */
const FOLDERS = ['direct', 'feedback', 'support'];
const folderFor = (source) =>
	source === 'feedback' || source === 'qa' ? 'feedback' : source === 'support' ? 'support' : 'direct';

class MessageStore {
	constructor(pool) {
		this.pool = pool;
	}

	// ========================
	// CONVERSATION OPERATIONS
	// ========================

	/**
	 * Get all conversations for a user with latest message preview
	 */
	async getUserConversations(userId) {
		try {
			const sql = `
        SELECT 
          cl.*,
          CASE 
            WHEN cl.user1_id = $1 THEN cl.user2_name
            ELSE cl.user1_name
          END as other_user_name,
          CASE 
            WHEN cl.user1_id = $1 THEN cl.user2_avatar
            ELSE cl.user1_avatar
          END as other_user_avatar,
          CASE 
            WHEN cl.user1_id = $1 THEN cl.user2_id
            ELSE cl.user1_id
          END as other_user_id,
          CASE 
            WHEN cl.user1_id = $1 THEN cl.user1_unread_count
            ELSE cl.user2_unread_count
          END as unread_count
        FROM conversation_list cl
        WHERE cl.user1_id = $1 OR cl.user2_id = $1
        ORDER BY cl.last_message_at DESC
      `;

			const res = await this.pool.query(sql, [userId]);
			return res.rows;
		} catch (error) {
			throw new Error(`Can't retrieve user conversations: ${error}`);
		}
	}

	/**
	 * Get or create conversation between two users
	 */
	async getOrCreateConversation(userId1, userId2, folder = 'direct') {
		try {
			const res = await this.pool.query(
				'SELECT get_or_create_conversation($1, $2, $3) as conversation_id',
				[userId1, userId2, folder]
			);
			return res.rows[0].conversation_id;
		} catch (error) {
			throw new Error(`Could not get or create conversation: ${error}`);
		}
	}

	/**
	 * Get conversation details with participant info
	 */
	async getConversation(conversationId, userId) {
		try {
			const sql = `
        SELECT 
          c.*,
          CASE 
            WHEN c.user1_id = $2 THEN u2.name
            ELSE u1.name
          END as other_user_name,
          CASE 
            WHEN c.user1_id = $2 THEN u2.avatar
            ELSE u1.avatar
          END as other_user_avatar,
          CASE 
            WHEN c.user1_id = $2 THEN u2.id
            ELSE u1.id
          END as other_user_id
        FROM conversations c
        JOIN users u1 ON c.user1_id = u1.id
        JOIN users u2 ON c.user2_id = u2.id
        WHERE c.id = $1 AND ($2 = c.user1_id OR $2 = c.user2_id)
      `;

			const res = await this.pool.query(sql, [conversationId, userId]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Can't find conversation: ${error}`);
		}
	}

	// ========================
	// MESSAGE OPERATIONS
	// ========================

	/**
	 * Get all messages in a conversation (excluding those deleted by user)
	 */
	async getConversationMessages(
		conversationId,
		userId,
		limit = 50,
		offset = 0,
		{ beforeId = null, afterId = null } = {}
	) {
		try {
			// First verify user has access to this conversation
			const accessSql = `
        SELECT id FROM conversations 
        WHERE id = $1 AND ($2 = user1_id OR $2 = user2_id)
      `;

			const accessRes = await this.pool.query(accessSql, [conversationId, userId]);

			if (accessRes.rows.length === 0) {
				throw new Error('Access denied to conversation');
			}

			// Get messages excluding those deleted by current user
			const sql = `
        SELECT 
          m.*,
          u.name as sender_name,
          u.avatar as sender_avatar,
          -- the message this one replies to (hidden if this viewer deleted it)
          CASE WHEN r.id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM message_deletions rd WHERE rd.message_id = r.id AND rd.user_id = $2
          ) THEN LEFT(r.text, 200) END AS reply_to_text,
          r.sender_id AS reply_to_sender_id,
          ru.name AS reply_to_sender_name
        FROM messages m
        JOIN users u ON m.sender_id = u.id
        LEFT JOIN messages r ON r.id = m.reply_to_id
        LEFT JOIN users ru ON ru.id = r.sender_id
        WHERE m.conversation_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM message_deletions md 
          WHERE md.message_id = m.id AND md.user_id = $2
        )
        AND ($5::int IS NULL OR m.id < $5)
        AND ($6::int IS NULL OR m.id > $6)
      `;
			// The newest messages (older ones page in with before_id); after_id: only what's new since
			const paged = `SELECT * FROM (${sql} ORDER BY m.id ${afterId ? 'ASC' : 'DESC'} LIMIT $3 OFFSET $4) w ORDER BY w.id ASC`;

			const res = await this.pool.query(paged, [
				conversationId,
				userId,
				limit,
				offset,
				beforeId,
				afterId,
			]);
			return res.rows;
		} catch (error) {
			throw new Error(`Can't retrieve conversation messages: ${error}`);
		}
	}

	/**
	 * Send new message
	 */
	async sendMessage(senderId, recipientId, text, replyToId = null, attachment = null, source = null, folder = null) {
		try {
			// The pair's conversation in this folder (practice questions and Q&A go
			// to Feedback, support requests to Support, everything else to Messages)
			const conversationId = await this.getOrCreateConversation(
				senderId,
				recipientId,
				folder || folderFor(source)
			);

			// Insert message
			const sql = `
        INSERT INTO messages (conversation_id, sender_id, text, message_status, sent_at, reply_to_id,
          attachment_id, attachment_kind, attachment_format, attachment_name, attachment_bytes, source)
        VALUES ($1, $2, $3, 'sent', CURRENT_TIMESTAMP,
          -- only a message from this same conversation can be replied to
          (SELECT id FROM messages WHERE id = $4 AND conversation_id = $1),
          $5, $6, $7, $8, $9, $10)
        RETURNING *
      `;

			const a = attachment || {};
			const res = await this.pool.query(sql, [
				conversationId,
				senderId,
				text,
				replyToId,
				a.id || null,
				a.kind || null,
				a.format || null,
				a.name || null,
				a.bytes || null,
				source,
			]);
			const message = res.rows[0];
			if (message.reply_to_id) {
				const q = await this.pool.query(
					`SELECT r.sender_id AS reply_to_sender_id, ru.name AS reply_to_sender_name,
					        LEFT(r.text, 200) AS reply_to_text
					 FROM messages r JOIN users ru ON ru.id = r.sender_id WHERE r.id = $1`,
					[message.reply_to_id]
				);
				Object.assign(message, q.rows[0]);
			}
			return message;
		} catch (error) {
			throw new Error(`Could not send message: ${error}`);
		}
	}

	/**
	 * Mark message as read
	 */
	async markMessageRead(messageId, userId) {
		try {
			// Only allow marking messages as read if user is the recipient (not sender)
			const sql = `
        UPDATE messages SET 
          message_status = 'read',
          read_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $1 
        AND sender_id != $2
        AND message_status = 'sent'
        AND conversation_id IN (
          SELECT id FROM conversations WHERE user1_id = $2 OR user2_id = $2
        )
        RETURNING id, conversation_id, message_status, read_at
      `;

			const res = await this.pool.query(sql, [messageId, userId]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not mark message as read: ${error}`);
		}
	}

	/**
	 * Edit one's own message (not a deleted one). Returns the message, or null.
	 */
	async editMessage(messageId, userId, text) {
		const res = await this.pool.query(
			`UPDATE messages SET text = $3, edited_at = NOW(), updated_at = NOW()
			 WHERE id = $1 AND sender_id = $2 AND text <> '[Message deleted]'
			 RETURNING *`,
			[messageId, userId, text]
		);
		return res.rows[0] || null;
	}

	/**
	 * Read receipts: whether the other person has read each message this user
	 * sent in the conversation, and when (read_at is empty for reads recorded
	 * before it was kept). Null if the user isn't in the conversation.
	 */
	async readStatus(conversationId, userId) {
		const member = await this.pool.query(
			'SELECT 1 FROM conversations WHERE id = $1 AND (user1_id = $2 OR user2_id = $2)',
			[conversationId, userId]
		);
		if (!member.rows.length) return null;
		const res = await this.pool.query(
			`SELECT id, message_status, read_at FROM messages
			 WHERE conversation_id = $1 AND sender_id = $2 ORDER BY id`,
			[conversationId, userId]
		);
		return res.rows;
	}

	/**
	 * Mark all messages in conversation as read (for recipient)
	 */
	async markConversationRead(conversationId, userId) {
		try {
			const sql = `
        UPDATE messages SET 
          message_status = 'read',
          read_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
        WHERE conversation_id = $1 
        AND sender_id != $2
        AND message_status = 'sent'
        AND NOT EXISTS (
          SELECT 1 FROM message_deletions md 
          WHERE md.message_id = messages.id AND md.user_id = $2
        )
      `;

			const res = await this.pool.query(sql, [conversationId, userId]);
			return { marked_count: res.rowCount };
		} catch (error) {
			throw new Error(`Could not mark conversation as read: ${error}`);
		}
	}

	// ========================
	// MESSAGE DELETION OPERATIONS
	// ========================

	/**
	 * Delete message for specific user (hide from their view only)
	 */
	async deleteMessageForUser(messageId, userId) {
		try {
			// First verify the message exists and user has access to it
			const accessSql = `
        SELECT m.id FROM messages m
        JOIN conversations c ON m.conversation_id = c.id
        WHERE m.id = $1 AND (c.user1_id = $2 OR c.user2_id = $2)
      `;

			const accessRes = await this.pool.query(accessSql, [messageId, userId]);

			if (accessRes.rows.length === 0) {
				throw new Error('Message not found or access denied');
			}

			// Insert into message_deletions table
			const sql = `
        INSERT INTO message_deletions (message_id, user_id)
        VALUES ($1, $2)
        ON CONFLICT (message_id, user_id) DO NOTHING
        RETURNING *
      `;

			const res = await this.pool.query(sql, [messageId, userId]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not delete message for user: ${error}`);
		}
	}

	/**
	 * Restore deleted message for user (undo delete)
	 */
	async restoreMessageForUser(messageId, userId) {
		try {
			const sql = `
        DELETE FROM message_deletions 
        WHERE message_id = $1 AND user_id = $2
        RETURNING *
      `;

			const res = await this.pool.query(sql, [messageId, userId]);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not restore message for user: ${error}`);
		}
	}

	/**
	 * Delete message globally (original method - only sender can do this)
	 */
	async deleteMessage(messageId, userId) {
		try {
			// Only allow sender to delete their own messages
			const sql = `
        UPDATE messages m SET 
          text = '[Message deleted]',
          attachment_id = NULL, attachment_kind = NULL, attachment_format = NULL,
          attachment_name = NULL, attachment_bytes = NULL,
          updated_at = CURRENT_TIMESTAMP
        FROM (SELECT id, attachment_id, attachment_kind FROM messages WHERE id = $1 AND sender_id = $2) old
        WHERE m.id = old.id
        RETURNING m.*, old.attachment_id AS removed_attachment_id, old.attachment_kind AS removed_attachment_kind
      `;

			const res = await this.pool.query(sql, [messageId, userId]);

			if (res.rows.length === 0) {
				throw new Error('Message not found or access denied');
			}

			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not delete message: ${error}`);
		}
	}

	/**
	 * Delete entire conversation for user (hide all messages from their view)
	 */
	async deleteConversationForUser(conversationId, userId) {
		try {

			// Verify user has access to this conversation
			const accessSql = `
        SELECT id FROM conversations 
        WHERE id = $1 AND ($2 = user1_id OR $2 = user2_id)
      `;
			const accessRes = await this.pool.query(accessSql, [conversationId, userId]);

			if (accessRes.rows.length === 0) {
				throw new Error('Access denied to conversation');
			}

			// Delete all messages in conversation for this user
			const deleteSql = `
        INSERT INTO message_deletions (message_id, user_id)
        SELECT m.id, $2
        FROM messages m
        WHERE m.conversation_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM message_deletions md 
          WHERE md.message_id = m.id AND md.user_id = $2
        )
      `;

			const res = await this.pool.query(deleteSql, [conversationId, userId]);

			// Check if all messages in conversation are now deleted by both users
			const checkAllDeletedSql = `
        SELECT COUNT(*) as total_messages,
               COUNT(md.message_id) as deleted_messages
        FROM messages m
        LEFT JOIN message_deletions md ON m.id = md.message_id
        WHERE m.conversation_id = $1
      `;
			const checkRes = await this.pool.query(checkAllDeletedSql, [conversationId]);
			
			// If all messages are deleted by all users, delete the conversation
			if (checkRes.rows[0].total_messages > 0 && 
				checkRes.rows[0].deleted_messages >= checkRes.rows[0].total_messages * 2) {
				await this.pool.query('DELETE FROM conversations WHERE id = $1', [conversationId]);
			}

			return { deleted_count: res.rowCount };
		} catch (error) {
			throw new Error(`Could not delete conversation for user: ${error}`);
		}
	}

	/**
	 * Delete conversation globally (original method - soft delete all messages)
	 */
	async deleteConversation(conversationId, userId) {
		try {

			// Verify user has access to this conversation
			const accessSql = `
        SELECT id FROM conversations 
        WHERE id = $1 AND ($2 = user1_id OR $2 = user2_id)
      `;
			const accessRes = await this.pool.query(accessSql, [conversationId, userId]);

			if (accessRes.rows.length === 0) {
				throw new Error('Access denied to conversation');
			}

			// Count messages before deletion
			const countRes = await this.pool.query(
				'SELECT COUNT(*) as count FROM messages WHERE conversation_id = $1', 
				[conversationId]
			);

			// Delete all message_deletions first (foreign key constraint)
			await this.pool.query(
				'DELETE FROM message_deletions WHERE message_id IN (SELECT id FROM messages WHERE conversation_id = $1)', 
				[conversationId]
			);

			// Delete all messages in the conversation
			await this.pool.query('DELETE FROM messages WHERE conversation_id = $1', [conversationId]);

			// Delete the conversation itself
			await this.pool.query('DELETE FROM conversations WHERE id = $1', [conversationId]);

			return { deleted_count: parseInt(countRes.rows[0].count) };
		} catch (error) {
			throw new Error(`Could not delete conversation: ${error}`);
		}
	}

	/**
	 * Get user's deleted messages (for recovery purposes)
	 */
	async getUserDeletedMessages(userId, limit = 50) {
		try {
			const sql = `
        SELECT 
          m.*,
          u.name as sender_name,
          u.avatar as sender_avatar,
          md.deleted_at
        FROM message_deletions md
        JOIN messages m ON md.message_id = m.id
        JOIN users u ON m.sender_id = u.id
        WHERE md.user_id = $1
        ORDER BY md.deleted_at DESC
        LIMIT $2
      `;

			const res = await this.pool.query(sql, [userId, limit]);
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get user deleted messages: ${error}`);
		}
	}

	// ========================
	// UTILITY METHODS
	// ========================

	/**
	 * Get unread message count for user (excluding deleted messages)
	 */
	async getUnreadCount(userId) {
		try {
			const sql = `
        SELECT COUNT(*) as unread_count
        FROM messages m
        JOIN conversations c ON m.conversation_id = c.id
        WHERE (c.user1_id = $1 OR c.user2_id = $1)
        AND m.sender_id != $1
        AND m.message_status = 'sent'
        AND NOT EXISTS (
          SELECT 1 FROM message_deletions md 
          WHERE md.message_id = m.id AND md.user_id = $1
        )
      `;

			const res = await this.pool.query(sql, [userId]);
			return parseInt(res.rows[0].unread_count);
		} catch (error) {
			throw new Error(`Could not get unread count: ${error}`);
		}
	}

	/**
	 * Get recent messages for user (across all conversations, excluding deleted)
	 */
	async getRecentMessages(userId, limit = 10) {
		try {
			const sql = `
        SELECT 
          m.*,
          u.name as sender_name,
          u.avatar as sender_avatar,
          CASE 
            WHEN c.user1_id = $1 THEN u2.name
            ELSE u1.name
          END as other_user_name
        FROM messages m
        JOIN conversations c ON m.conversation_id = c.id
        JOIN users u ON m.sender_id = u.id
        JOIN users u1 ON c.user1_id = u1.id
        JOIN users u2 ON c.user2_id = u2.id
        WHERE (c.user1_id = $1 OR c.user2_id = $1)
        AND NOT EXISTS (
          SELECT 1 FROM message_deletions md 
          WHERE md.message_id = m.id AND md.user_id = $1
        )
        ORDER BY m.sent_at DESC
        LIMIT $2
      `;

			const res = await this.pool.query(sql, [userId, limit]);
			return res.rows;
		} catch (error) {
			throw new Error(`Could not get recent messages: ${error}`);
		}
	}

	/**
	 * Search messages by text content (excluding deleted messages)
	 */
	async searchMessages(userId, searchTerm, limit = 20) {
		try {
			const sql = `
        SELECT 
          m.*,
          u.name as sender_name,
          c.id as conversation_id
        FROM messages m
        JOIN conversations c ON m.conversation_id = c.id
        JOIN users u ON m.sender_id = u.id
        WHERE (c.user1_id = $1 OR c.user2_id = $1)
        AND m.text ILIKE $2
        AND m.text != '[Message deleted]'
        AND NOT EXISTS (
          SELECT 1 FROM message_deletions md 
          WHERE md.message_id = m.id AND md.user_id = $1
        )
        ORDER BY m.sent_at DESC
        LIMIT $3
      `;

			const res = await this.pool.query(sql, [userId, `%${searchTerm}%`, limit]);
			return res.rows;
		} catch (error) {
			throw new Error(`Could not search messages: ${error}`);
		}
	}

	// ========================
	// ADMIN OPERATIONS
	// ========================

	/**
	 * Get all conversations (admin view)
	 */
	async getAllConversations() {
		try {
			const sql = `
        SELECT * FROM conversation_list
        ORDER BY last_message_at DESC
      `;

			const res = await this.pool.query(sql);
			return res.rows;
		} catch (error) {
			throw new Error(`Can't retrieve all conversations: ${error}`);
		}
	}

	/**
	 * Get message statistics
	 */
	async getMessageStats() {
		try {
			const sql = `
        SELECT 
          COUNT(*) as total_messages,
          COUNT(DISTINCT conversation_id) as total_conversations,
          COUNT(*) FILTER (WHERE message_status = 'sent') as unread_messages,
          COUNT(*) FILTER (WHERE message_status = 'read') as read_messages,
          COUNT(*) FILTER (WHERE sent_at >= CURRENT_DATE - INTERVAL '24 hours') as messages_last_24h,
          (SELECT COUNT(*) FROM message_deletions) as total_deletions,
          (SELECT COUNT(DISTINCT user_id) FROM message_deletions) as users_with_deletions
        FROM messages
        WHERE text != '[Message deleted]'
      `;

			const res = await this.pool.query(sql);
			return res.rows[0];
		} catch (error) {
			throw new Error(`Could not get message statistics: ${error}`);
		}
	}

	async runCleanup() {
		const client = await this.pool.connect();

		try {
			await client.query('BEGIN');

			// 1. Clean orphaned messages
			const result1 = await client.query(`
				DELETE FROM messages 
				WHERE conversation_id IN (
					SELECT c.id FROM conversations c
					WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = c.user1_id)
					AND NOT EXISTS (SELECT 1 FROM users WHERE id = c.user2_id)
				)
			`);

			// 2. Clean double-deleted messages
			const result2 = await client.query(`
				DELETE FROM messages m
				WHERE EXISTS (
					SELECT 1 FROM message_deletions md1 
					JOIN conversations c ON m.conversation_id = c.id
					WHERE md1.message_id = m.id AND md1.user_id = c.user1_id
					AND md1.deleted_at < CURRENT_DATE - INTERVAL '3 months'
				)
				AND EXISTS (
					SELECT 1 FROM message_deletions md2 
					JOIN conversations c ON m.conversation_id = c.id
					WHERE md2.message_id = m.id AND md2.user_id = c.user2_id
					AND md2.deleted_at < CURRENT_DATE - INTERVAL '3 months'
				)
			`);

			// 4. Clean empty conversations
			const result4 = await client.query(`
				DELETE FROM conversations 
				WHERE NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = conversations.id)
				AND created_at < CURRENT_DATE - INTERVAL '3 months'
			`);

			await client.query('COMMIT');

			return {
				orphaned_messages: result1.rowCount,
				double_deleted: result2.rowCount,
				empty_conversations: result4.rowCount,
			};
		} catch (error) {
			await client.query('ROLLBACK');
			throw error;
		} finally {
			client.release();
		}
	}
}

/**
 * Validation schemas for message data
 */
function validateMessage(message) {
	const messageSchema = Joi.object({
		sender_id: Joi.number().integer().positive().required(),
		recipient_id: Joi.number().integer().positive().required(),
		// May be empty when a photo or file is attached
		text: Joi.string().allow('').max(5000).required(),
		reply_to_id: Joi.number().integer().positive().allow(null),
	});

	return messageSchema.validate(message);
}

function validateConversation(conversation) {
	const conversationSchema = Joi.object({
		user1_id: Joi.number().integer().positive().required(),
		user2_id: Joi.number()
			.integer()
			.positive()
			.required()
			.invalid(Joi.ref('user1_id')),
	});

	return conversationSchema.validate(conversation);
}

module.exports = {
	MessageStore,
	FOLDERS,
	validateMessage,
	validateConversation,
};
