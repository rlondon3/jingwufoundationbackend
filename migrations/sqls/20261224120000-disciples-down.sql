DROP TABLE IF EXISTS disciple_items;
DROP TABLE IF EXISTS disciples;
DELETE FROM system_settings WHERE setting_key IN ('disciples_code_hash', 'disciples_code_set_at');
