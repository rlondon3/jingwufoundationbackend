// handlers/messages.js
require('dotenv').config();
const {
	MessageStore,
	FOLDERS,
	validateMessage,
	validateConversation,
} = require('../models/message');
const { broadcastNewMessage, broadcastMessageRead } = require('./messageEvents');

// Members never learn whether or when their messages were read: read state stays admin-only
const stripReads = (rows, viewer) =>
	viewer?.is_admin || !Array.isArray(rows)
		? rows
		: rows.map(({ message_status, read_at, is_read, ...m }) => m);
// ...and photos/files get a download link that expires
const hideReads = (rows, viewer) => withAttachmentUrls(stripReads(rows, viewer));

const { AttachmentError, signedAttachmentUpload, verifyAttachment, destroyAttachment, withAttachmentUrls } = require('../utilis/messageAttachments');
const { isAdmin, directStatus, restriction } = require('../utilis/instructorMessaging');
const { notifyNewMessage } = require('../utilis/messageEmails');
const {
	authenticationToken,
	authenticateUserId,
	requireAdmin,
} = require('../middleware/auth');

/**
 * Message Handlers - All business logic for messaging operations
 */

// ========================
// CONVERSATION HANDLERS
// ========================

/**
 * Get user's conversations
 * GET /users/:userId/conversations
 */
const getUserConversations = async (req, res) => {
	try {
		const userId = parseInt(req.params.userId);

		const pool = req.app.locals.pool;
		const store = new MessageStore(pool);
		let rawConversations = await store.getUserConversations(userId);
		// While a member's direct messaging is off, the instructor is gone from
		// their Messages folder (Feedback and Support stay)
		if (!req.user?.is_admin && (await restriction(pool, userId)).restricted) {
			const admins = new Set(
				(await pool.query('SELECT id FROM users WHERE is_admin')).rows.map((r) => r.id)
			);
			rawConversations = rawConversations.filter((c) => c.folder !== 'direct' || !admins.has(c.other_user_id));
		}

		// Format conversations for frontend
		const conversations = rawConversations.map((conv) => ({
			id: conv.conversation_id,
			user1_id: conv.user1_id,
			user2_id: conv.user2_id,
			created_at: conv.created_at,
			updated_at: conv.updated_at,
			last_message: conv.latest_message
				? {
						id: 0, // We don't have message ID in the view
						text: conv.latest_message,
						sender_id: conv.latest_sender_id,
						sent_at: conv.last_message_at,
						...(req.user?.is_admin ? { is_read: conv.latest_message_status === 'read' } : {}),
				  }
				: null,
			other_user: {
				id: conv.other_user_id,
				name: conv.other_user_name,
				avatar: conv.other_user_avatar,
			},
			unread_count: conv.unread_count || 0,
			folder: conv.folder || 'direct',
		}));

		return res.status(200).json(conversations);
	} catch (error) {
		console.error('Get user conversations error:', error);
		return res.status(500).json({ error: 'Failed to retrieve conversations' });
	}
};

/**
 * Get or create conversation between two users
 * POST /conversations
 */
const getOrCreateConversation = async (req, res) => {
	try {
		const { user1_id, user2_id } = req.body;
		// Only conversations you're in (the admin can open any)
		if (!req.user.is_admin && Number(user1_id) !== req.user.id && Number(user2_id) !== req.user.id) {
			return res.status(403).json({ error: 'You can only start your own conversations' });
		}

		// Validate conversation data
		const { error } = validateConversation({ user1_id, user2_id });
		if (error) {
			return res.status(400).json({ error: error.details[0].message });
		}

		const store = new MessageStore(req.app.locals.pool);
		const conversationId = await store.getOrCreateConversation(
			user1_id,
			user2_id
		);

		return res.status(200).json({ conversation_id: conversationId });
	} catch (error) {
		console.error('Get or create conversation error:', error);
		return res
			.status(500)
			.json({ error: 'Failed to get or create conversation' });
	}
};

// Someone asking for a conversation they aren't in: answer like getConversation
// does (404), not as a server error
const isAccessDenied = (error) =>
	/Access denied to conversation/.test(String(error?.message || error));
const accessDenied = (res) =>
	res.status(404).json({ error: 'Conversation not found or access denied' });

/**
 * Get conversation details
 * GET /conversations/:id
 */
const getConversation = async (req, res) => {
	try {
		const conversationId = parseInt(req.params.id);
		const userId = req.user.id;

		const store = new MessageStore(req.app.locals.pool);
		const conversation = await store.getConversation(conversationId, userId);

		if (!conversation) {
			return res
				.status(404)
				.json({ error: 'Conversation not found or access denied' });
		}

		return res.status(200).json(conversation);
	} catch (error) {
		console.error('Get conversation error:', error);
		return res.status(500).json({ error: 'Failed to retrieve conversation' });
	}
};

// ========================
// MESSAGE HANDLERS
// ========================

/**
 * Get messages in a conversation
 * GET /conversations/:id/messages?limit=50&offset=0
 */
const getConversationMessages = async (req, res) => {
	try {
		const conversationId = parseInt(req.params.id);
		const userId = req.user.id;
		const limit = parseInt(req.query.limit) || 50;
		const offset = parseInt(req.query.offset) || 0;
		// before_id: older messages (scrolling back); after_id: new since the last one shown
		const beforeId = parseInt(req.query.before_id) || null;
		const afterId = parseInt(req.query.after_id) || null;

		if (limit > 100) {
			return res.status(400).json({ error: 'Limit cannot exceed 100' });
		}

		const store = new MessageStore(req.app.locals.pool);
		const messages = await store.getConversationMessages(
			conversationId,
			userId,
			limit,
			offset,
			{ beforeId, afterId }
		);

		return res.status(200).json(hideReads(messages, req.user));
	} catch (error) {
		if (isAccessDenied(error)) return accessDenied(res);
		console.error('Get conversation messages error:', error);
		return res.status(500).json({ error: 'Failed to retrieve messages' });
	}
};

/**
 * Send new message
 * POST /messages
 */
const sendMessage = async (req, res) => {
	try {
		const messageData = {
			sender_id: req.user.id,
			recipient_id: req.body.recipient_id,
			text: req.body.text,
			reply_to_id: req.body.reply_to_id ?? null,
		};

		// Validate message data
		const { error } = validateMessage(messageData);
		if (error) {
			return res.status(400).json({ error: error.details[0].message });
		}

		// One photo or file, uploaded to private storage first
		let attachment = null;
		if (req.body.attachment) attachment = await verifyAttachment(req.user.id, req.body.attachment);
		messageData.text = String(messageData.text || '').trim();
		if (!messageData.text && !attachment) return res.status(400).json({ error: 'Write a message or attach a file.' });

		// Which folder: members write in Messages only (Feedback and Support have their own forms)
		const folder = req.body.folder ?? 'direct';
		if (!FOLDERS.includes(folder)) {
			if (attachment) destroyAttachment(attachment.id, attachment.kind).catch(() => {});
			return res.status(400).json({ error: 'Unknown folder' });
		}
		if (folder !== 'direct' && !req.user.is_admin) {
			if (attachment) destroyAttachment(attachment.id, attachment.kind).catch(() => {});
			return res.status(403).json({
				error: 'Use the feedback question or the Support form to write here.',
				code: 'use_folder_form',
			});
		}

		// Members write to the instructor only as a reply (see utilis/instructorMessaging.js)
		const pool = req.app.locals.pool;
		if (!req.user.is_admin && (await isAdmin(pool, Number(messageData.recipient_id)))) {
			const direct = await directStatus(pool, req.user.id, Number(messageData.recipient_id));
			if (!direct.allowed) {
				if (attachment) destroyAttachment(attachment.id, attachment.kind).catch(() => {});
				return res.status(403).json({
					error: direct.restricted
						? 'Direct messaging is not available on this account. Use Support for help with the site, your account or billing, and feedback for questions about practice.'
						: 'Messages here are for help. Use Support for the site, your account or billing, and feedback for questions about practice.',
					code: direct.restricted ? 'messaging_restricted' : 'use_topics',
				});
			}
		}

		const store = new MessageStore(pool);
		const message = await store.sendMessage(
			messageData.sender_id,
			messageData.recipient_id,
			messageData.text,
			messageData.reply_to_id,
			attachment,
			null,
			folder
		);

		// Email the recipient (once per unread batch); never holds up the send
		notifyNewMessage(req.app.locals.pool, message, Number(messageData.recipient_id)).catch((err) =>
			console.error('New message email failed:', err.message)
		);

		return res.status(201).json(withAttachmentUrls(message));
	} catch (error) {
		if (error instanceof AttachmentError) return res.status(400).json({ error: error.message });
		console.error('Send message error:', error);
		return res.status(500).json({ error: 'Failed to send message' });
	}
};

/**
 * Mark message as read
 * PUT /messages/:id/read
 */
const markMessageRead = async (req, res) => {
	try {
		const messageId = parseInt(req.params.id);
		const userId = req.user.id;

		const store = new MessageStore(req.app.locals.pool);
		const message = await store.markMessageRead(messageId, userId);

		if (!message) {
			return res
				.status(404)
				.json({ error: 'Message not found or already read' });
		}

		return res.status(200).json(message);
	} catch (error) {
		console.error('Mark message read error:', error);
		return res.status(500).json({ error: 'Failed to mark message as read' });
	}
};

/**
 * Mark all messages in conversation as read
 * PUT /conversations/:id/read
 */
const markConversationRead = async (req, res) => {
	try {
		const conversationId = parseInt(req.params.id);
		const userId = req.user.id;

		const store = new MessageStore(req.app.locals.pool);
		const result = await store.markConversationRead(conversationId, userId);

		// Broadcast message read event to user via SSE
		broadcastMessageRead(userId, {
			conversationId: conversationId,
			readCount: result.messages_marked_read || 0
		});

		return res.status(200).json(result);
	} catch (error) {
		console.error('Mark conversation read error:', error);
		return res
			.status(500)
			.json({ error: 'Failed to mark conversation as read' });
	}
};

// ========================
// MESSAGE DELETION HANDLERS
// ========================

/**
 * Delete message for current user only (hide from their view)
 * DELETE /messages/:id/delete-for-me
 */
const deleteMessageForUser = async (req, res) => {
	try {
		const messageId = parseInt(req.params.id);
		const userId = req.user.id;

		const store = new MessageStore(req.app.locals.pool);
		const result = await store.deleteMessageForUser(messageId, userId);

		if (!result) {
			return res
				.status(404)
				.json({ error: 'Message not found or already deleted' });
		}

		return res.status(200).json({
			message: 'Message hidden from your view',
			deleted_for_user: result,
		});
	} catch (error) {
		console.error('Delete message for user error:', error);
		return res.status(500).json({ error: 'Failed to delete message for user' });
	}
};

/**
 * Restore deleted message for current user
 * POST /messages/:id/restore
 */
const restoreMessageForUser = async (req, res) => {
	try {
		const messageId = parseInt(req.params.id);
		const userId = req.user.id;

		const store = new MessageStore(req.app.locals.pool);
		const result = await store.restoreMessageForUser(messageId, userId);

		if (!result) {
			return res
				.status(404)
				.json({ error: 'Message not found in deleted items' });
		}

		return res.status(200).json({
			message: 'Message restored to your view',
			restored: result,
		});
	} catch (error) {
		console.error('Restore message for user error:', error);
		return res.status(500).json({ error: 'Failed to restore message' });
	}
};

/**
 * Delete message globally (sender only - original functionality)
 * DELETE /messages/:id
 */
const deleteMessage = async (req, res) => {
	try {
		const messageId = parseInt(req.params.id);
		const userId = req.user.id;

		const store = new MessageStore(req.app.locals.pool);
		const message = await store.deleteMessage(messageId, userId);
		if (message.removed_attachment_id) {
			destroyAttachment(message.removed_attachment_id, message.removed_attachment_kind).catch((err) =>
				console.error('Could not delete a message attachment:', err.message)
			);
		}

		return res.status(200).json({
			message: 'Message deleted for everyone',
			deleted_message: message,
		});
	} catch (error) {
		console.error('Delete message error:', error);
		return res.status(500).json({ error: 'Failed to delete message' });
	}
};

/**
 * Delete conversation for current user only (hide from their view)
 * DELETE /conversations/:id/delete-for-me
 */
const deleteConversationForUser = async (req, res) => {
	try {
		const conversationId = parseInt(req.params.id);
		const userId = req.user.id;

		const store = new MessageStore(req.app.locals.pool);
		const result = await store.deleteConversationForUser(
			conversationId,
			userId
		);

		return res.status(200).json({
			message: 'Conversation hidden from your view',
			deleted_count: result.deleted_count,
		});
	} catch (error) {
		if (isAccessDenied(error)) return accessDenied(res);
		console.error('Delete conversation for user error:', error);
		return res
			.status(500)
			.json({ error: 'Failed to delete conversation for user' });
	}
};

/**
 * Delete conversation globally (original functionality)
 * DELETE /conversations/:id
 */
const deleteConversation = async (req, res) => {
	try {
		const conversationId = parseInt(req.params.id);
		const userId = req.user.id;

		const store = new MessageStore(req.app.locals.pool);
		const result = await store.deleteConversation(conversationId, userId);

		return res.status(200).json({
			message: 'Conversation deleted for everyone',
			deleted_count: result.deleted_count,
		});
	} catch (error) {
		if (isAccessDenied(error)) return accessDenied(res);
		console.error('Delete conversation error:', error);
		return res.status(500).json({ error: 'Failed to delete conversation' });
	}
};

/**
 * Get user's deleted messages (for recovery)
 * GET /users/:userId/messages/deleted
 */
const getUserDeletedMessages = async (req, res) => {
	try {
		const userId = parseInt(req.params.userId);
		const limit = parseInt(req.query.limit) || 50;

		if (limit > 100) {
			return res.status(400).json({ error: 'Limit cannot exceed 100' });
		}

		const store = new MessageStore(req.app.locals.pool);
		const messages = await store.getUserDeletedMessages(userId, limit);

		return res.status(200).json(hideReads(messages, req.user));
	} catch (error) {
		console.error('Get user deleted messages error:', error);
		return res.status(500).json({ error: 'Failed to get deleted messages' });
	}
};

// ========================
// UTILITY HANDLERS
// ========================

/**
 * Get unread message count for user
 * GET /users/:userId/messages/unread-count
 */
const getUnreadCount = async (req, res) => {
	try {
		const userId = parseInt(req.params.userId);

		const store = new MessageStore(req.app.locals.pool);
		const count = await store.getUnreadCount(userId);

		return res.status(200).json({ unread_count: count });
	} catch (error) {
		console.error('Get unread count error:', error);
		return res.status(500).json({ error: 'Failed to get unread count' });
	}
};

/**
 * Get recent messages for user
 * GET /users/:userId/messages/recent?limit=10
 */
const getRecentMessages = async (req, res) => {
	try {
		const userId = parseInt(req.params.userId);
		const limit = parseInt(req.query.limit) || 10;

		if (limit > 50) {
			return res.status(400).json({ error: 'Limit cannot exceed 50' });
		}

		const store = new MessageStore(req.app.locals.pool);
		const messages = await store.getRecentMessages(userId, limit);

		return res.status(200).json(hideReads(messages, req.user));
	} catch (error) {
		console.error('Get recent messages error:', error);
		return res.status(500).json({ error: 'Failed to get recent messages' });
	}
};

/**
 * Search messages
 * GET /users/:userId/messages/search?q=searchTerm&limit=20
 */
const searchMessages = async (req, res) => {
	try {
		const userId = parseInt(req.params.userId);
		const searchTerm = req.query.q;
		const limit = parseInt(req.query.limit) || 20;

		if (!searchTerm) {
			return res.status(400).json({ error: 'Search term is required' });
		}

		if (searchTerm.length < 2) {
			return res
				.status(400)
				.json({ error: 'Search term must be at least 2 characters' });
		}

		if (limit > 100) {
			return res.status(400).json({ error: 'Limit cannot exceed 100' });
		}

		const store = new MessageStore(req.app.locals.pool);
		const messages = await store.searchMessages(userId, searchTerm, limit);

		return res.status(200).json(hideReads(messages, req.user));
	} catch (error) {
		console.error('Search messages error:', error);
		return res.status(500).json({ error: 'Failed to search messages' });
	}
};

// ========================
// ADMIN HANDLERS
// ========================

/**
 * Get all conversations (admin view)
 * GET /admin/conversations
 */
const getAllConversations = async (req, res) => {
	try {
		const store = new MessageStore(req.app.locals.pool);
		const conversations = await store.getAllConversations();

		return res.status(200).json(conversations);
	} catch (error) {
		console.error('Get all conversations error:', error);
		return res
			.status(500)
			.json({ error: 'Failed to retrieve all conversations' });
	}
};

/**
 * Get message statistics
 * GET /admin/messages/stats
 */
const getMessageStats = async (req, res) => {
	try {
		const store = new MessageStore(req.app.locals.pool);
		const stats = await store.getMessageStats();

		return res.status(200).json(stats);
	} catch (error) {
		console.error('Get message stats error:', error);
		return res.status(500).json({ error: 'Failed to get message statistics' });
	}
};


/**
 * Message route handler - manages all messaging-related endpoints
 */
const messages_route = (app) => {
	// User conversation routes
	app.get(
		'/users/:userId/conversations',
		authenticateUserId,
		getUserConversations
	);
	app.get(
		'/users/:userId/messages/unread-count',
		authenticateUserId,
		getUnreadCount
	);
	app.get(
		'/users/:userId/messages/recent',
		authenticateUserId,
		getRecentMessages
	);
	app.get('/users/:userId/messages/search', authenticateUserId, searchMessages);

	// User deleted messages
	app.get(
		'/users/:userId/messages/deleted',
		authenticateUserId,
		getUserDeletedMessages
	);

	// Conversation routes
	app.post('/conversations', authenticationToken, getOrCreateConversation);
	app.get('/conversations/:id', authenticationToken, getConversation);
	app.get(
		'/conversations/:id/messages',
		authenticationToken,
		getConversationMessages
	);
	app.put('/conversations/:id/read', authenticationToken, markConversationRead);
	// Read receipts on the admin's own messages ("Seen 3:42 PM"); members don't get them
	app.get('/conversations/:id/read-status', authenticationToken, requireAdmin, async (req, res) => {
		try {
			const rows = await new MessageStore(req.app.locals.pool).readStatus(parseInt(req.params.id, 10), req.user.id);
			if (!rows) return res.status(404).json({ error: 'Conversation not found' });
			return res.status(200).json(rows);
		} catch (error) {
			console.error('Read status error:', error);
			return res.status(500).json({ error: 'Could not load read receipts' });
		}
	});

	// Conversation deletion routes
	app.delete('/conversations/:id', authenticationToken, deleteConversation); // Global delete
	app.delete(
		'/conversations/:id/delete-for-me',
		authenticationToken,
		deleteConversationForUser
	); // Per-user delete

	// Message routes
	app.post('/messages', authenticationToken, sendMessage);
	app.put('/messages/:id/read', authenticationToken, markMessageRead);
	// Edit your own message
	app.put('/messages/:id', authenticationToken, async (req, res) => {
		try {
			const text = String(req.body?.text ?? '').trim();
			if (!text) return res.status(400).json({ error: 'A message can\'t be empty. Delete it instead.' });
			if (text.length > 5000) return res.status(400).json({ error: 'Messages can be up to 5,000 characters.' });
			const message = await new MessageStore(req.app.locals.pool).editMessage(parseInt(req.params.id, 10), req.user.id, text);
			if (!message) return res.status(404).json({ error: 'Message not found' });
			return res.json(withAttachmentUrls(stripReads([message], req.user)[0]));
		} catch (error) {
			console.error('Edit message error:', error);
			return res.status(500).json({ error: 'Could not edit the message' });
		}
	});
	// Signed fields to upload one photo or file straight to private storage
	app.post('/messages/attachments/upload', authenticationToken, (req, res) => {
		try {
			return res.json(signedAttachmentUpload(req.user.id, req.body?.kind));
		} catch (error) {
			if (error instanceof AttachmentError) return res.status(400).json({ error: error.message });
			console.error('Attachment upload signing failed:', error.message);
			return res.status(500).json({ error: 'Attachments are not available right now' });
		}
	});

	// Message deletion routes
	app.delete('/messages/:id', authenticationToken, deleteMessage); // Global delete (sender only)
	app.delete(
		'/messages/:id/delete-for-me',
		authenticationToken,
		deleteMessageForUser
	); // Per-user delete
	app.post('/messages/:id/restore', authenticationToken, restoreMessageForUser); // Restore deleted message

	// Admin routes
	app.get(
		'/admin/conversations',
		authenticationToken,
		requireAdmin,
		getAllConversations
	);
	app.get(
		'/admin/messages/stats',
		authenticationToken,
		requireAdmin,
		getMessageStats
	);
};

module.exports = messages_route;
