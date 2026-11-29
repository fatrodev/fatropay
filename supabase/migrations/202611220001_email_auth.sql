CREATE TABLE IF NOT EXISTS fatropay.auth_email_verifications (
  user_id TEXT PRIMARY KEY REFERENCES fatropay.users(id) ON DELETE CASCADE,
  verified_at BIGINT
);

CREATE TABLE IF NOT EXISTS fatropay.auth_email_tokens (
  user_id TEXT NOT NULL REFERENCES fatropay.users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'reset')),
  token_hash TEXT NOT NULL UNIQUE,
  requested_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, purpose)
);

ALTER TABLE fatropay.auth_email_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE fatropay.auth_email_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.auth_email_verifications, fatropay.auth_email_tokens FROM PUBLIC;

DO $$
DECLARE role_name TEXT;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON fatropay.auth_email_verifications, fatropay.auth_email_tokens FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
