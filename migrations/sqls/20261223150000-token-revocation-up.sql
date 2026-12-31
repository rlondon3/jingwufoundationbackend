-- Sign-ins issued before this time stop working (password change, admin rights removed)
ALTER TABLE users ADD COLUMN IF NOT EXISTS tokens_valid_after TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION users_revoke_tokens() RETURNS trigger AS $$
BEGIN
  IF NEW.password IS DISTINCT FROM OLD.password
     OR (OLD.is_admin AND NOT COALESCE(NEW.is_admin, false))
     OR (COALESCE(OLD.is_active, true) AND NEW.is_active = false) THEN
    NEW.tokens_valid_after := NOW();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS users_revoke_tokens ON users;
CREATE TRIGGER users_revoke_tokens BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION users_revoke_tokens();
