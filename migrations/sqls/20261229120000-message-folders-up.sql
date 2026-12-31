-- Messages folders: each pair of people has up to three conversations, one per
-- folder. direct: direct messaging (what messaging-off turns off); feedback:
-- practice questions (free feedback questions, Series Pass Q&A) and their
-- answers; support: support requests and their answers.
ALTER TABLE conversations ADD COLUMN folder TEXT NOT NULL DEFAULT 'direct'
	CHECK (folder IN ('direct', 'feedback', 'support'));
ALTER TABLE conversations DROP CONSTRAINT conversations_user1_id_user2_id_key;
ALTER TABLE conversations ADD CONSTRAINT conversations_pair_folder_key UNIQUE (user1_id, user2_id, folder);

CREATE OR REPLACE FUNCTION public.get_or_create_conversation(user_a_id integer, user_b_id integer, conv_folder text)
 RETURNS integer
 LANGUAGE plpgsql
AS $function$
DECLARE
	conv_id INTEGER;
	smaller_id INTEGER := LEAST(user_a_id, user_b_id);
	larger_id INTEGER := GREATEST(user_a_id, user_b_id);
BEGIN
	INSERT INTO conversations (user1_id, user2_id, folder)
	VALUES (smaller_id, larger_id, conv_folder)
	ON CONFLICT (user1_id, user2_id, folder) DO NOTHING
	RETURNING id INTO conv_id;
	IF conv_id IS NULL THEN
		SELECT id INTO conv_id FROM conversations
		WHERE user1_id = smaller_id AND user2_id = larger_id AND folder = conv_folder;
	END IF;
	RETURN conv_id;
END;
$function$;

-- The two-argument form keeps meaning direct messaging
CREATE OR REPLACE FUNCTION public.get_or_create_conversation(user_a_id integer, user_b_id integer)
 RETURNS integer
 LANGUAGE sql
AS $function$
	SELECT public.get_or_create_conversation(user_a_id, user_b_id, 'direct');
$function$;

-- New column at the end (CREATE OR REPLACE VIEW keeps the existing columns in order)
CREATE OR REPLACE VIEW conversation_list AS
 SELECT c.id AS conversation_id,
    c.user1_id,
    c.user2_id,
    c.last_message_at,
    u1.name AS user1_name,
    u1.avatar AS user1_avatar,
    u2.name AS user2_name,
    u2.avatar AS user2_avatar,
    latest_msg.text AS latest_message,
    latest_msg.sender_id AS latest_sender_id,
    latest_msg.message_status AS latest_message_status,
    ( SELECT count(*) AS count
           FROM messages m
          WHERE m.conversation_id = c.id AND m.sender_id <> c.user1_id AND m.message_status::text = 'sent'::text) AS user1_unread_count,
    ( SELECT count(*) AS count
           FROM messages m
          WHERE m.conversation_id = c.id AND m.sender_id <> c.user2_id AND m.message_status::text = 'sent'::text) AS user2_unread_count,
    c.folder
   FROM conversations c
     JOIN users u1 ON c.user1_id = u1.id
     JOIN users u2 ON c.user2_id = u2.id
     LEFT JOIN LATERAL ( SELECT messages.text,
            messages.sender_id,
            messages.message_status
           FROM messages
          WHERE messages.conversation_id = c.id
          ORDER BY messages.sent_at DESC
         LIMIT 1) latest_msg ON true;

-- Move existing practice questions and support requests into their folders,
-- with the answers given to them (replies to a moved message)
CREATE TEMP TABLE folder_moves AS
	SELECT m.id, m.conversation_id AS old_conv, c.user1_id, c.user2_id,
		CASE WHEN m.source = 'support' THEN 'support' ELSE 'feedback' END AS folder
	FROM messages m JOIN conversations c ON c.id = m.conversation_id
	WHERE m.source IN ('feedback', 'qa', 'support') AND c.folder = 'direct';
INSERT INTO folder_moves
	SELECT r.id, r.conversation_id, f.user1_id, f.user2_id, f.folder
	FROM messages r JOIN folder_moves f ON f.id = r.reply_to_id
	WHERE r.conversation_id = f.old_conv AND r.id NOT IN (SELECT id FROM folder_moves);
UPDATE messages m SET conversation_id = public.get_or_create_conversation(f.user1_id, f.user2_id, f.folder)
FROM folder_moves f WHERE f.id = m.id;
-- Each conversation's last message time after the move
UPDATE conversations c SET last_message_at = COALESCE(
	(SELECT MAX(sent_at) FROM messages WHERE conversation_id = c.id), c.created_at);
-- A direct conversation left with no messages is removed
DELETE FROM conversations c WHERE c.folder = 'direct' AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = c.id)
	AND c.id IN (SELECT old_conv FROM folder_moves);
DROP TABLE folder_moves;
