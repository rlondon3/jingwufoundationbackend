-- Folder conversations' messages go back to the pair's direct conversation
UPDATE messages m SET conversation_id = public.get_or_create_conversation(c.user1_id, c.user2_id, 'direct')
FROM conversations c WHERE c.id = m.conversation_id AND c.folder <> 'direct';
DELETE FROM conversations WHERE folder <> 'direct';
DROP VIEW conversation_list;
CREATE VIEW conversation_list AS
 SELECT c.id AS conversation_id, c.user1_id, c.user2_id, c.last_message_at,
    u1.name AS user1_name, u1.avatar AS user1_avatar, u2.name AS user2_name, u2.avatar AS user2_avatar,
    latest_msg.text AS latest_message, latest_msg.sender_id AS latest_sender_id, latest_msg.message_status AS latest_message_status,
    ( SELECT count(*) FROM messages m WHERE m.conversation_id = c.id AND m.sender_id <> c.user1_id AND m.message_status::text = 'sent') AS user1_unread_count,
    ( SELECT count(*) FROM messages m WHERE m.conversation_id = c.id AND m.sender_id <> c.user2_id AND m.message_status::text = 'sent') AS user2_unread_count
   FROM conversations c JOIN users u1 ON c.user1_id = u1.id JOIN users u2 ON c.user2_id = u2.id
     LEFT JOIN LATERAL ( SELECT text, sender_id, message_status FROM messages WHERE conversation_id = c.id ORDER BY sent_at DESC LIMIT 1) latest_msg ON true;
DROP FUNCTION public.get_or_create_conversation(integer, integer);
DROP FUNCTION public.get_or_create_conversation(integer, integer, text);
CREATE OR REPLACE FUNCTION public.get_or_create_conversation(user_a_id integer, user_b_id integer)
 RETURNS integer LANGUAGE plpgsql AS $function$
DECLARE conv_id INTEGER;
BEGIN
	SELECT id INTO conv_id FROM conversations WHERE user1_id = LEAST(user_a_id, user_b_id) AND user2_id = GREATEST(user_a_id, user_b_id);
	IF conv_id IS NULL THEN
		INSERT INTO conversations (user1_id, user2_id) VALUES (LEAST(user_a_id, user_b_id), GREATEST(user_a_id, user_b_id)) RETURNING id INTO conv_id;
	END IF;
	RETURN conv_id;
END;
$function$;
ALTER TABLE conversations DROP CONSTRAINT conversations_pair_folder_key;
ALTER TABLE conversations ADD CONSTRAINT conversations_user1_id_user2_id_key UNIQUE (user1_id, user2_id);
ALTER TABLE conversations DROP COLUMN folder;
