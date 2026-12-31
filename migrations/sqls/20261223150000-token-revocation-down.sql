DROP TRIGGER IF EXISTS users_revoke_tokens ON users;
DROP FUNCTION IF EXISTS users_revoke_tokens();
ALTER TABLE users DROP COLUMN IF EXISTS tokens_valid_after;
