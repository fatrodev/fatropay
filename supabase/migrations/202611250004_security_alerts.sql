CREATE TABLE IF NOT EXISTS fatropay.auth_totp (
    user_id TEXT PRIMARY KEY REFERENCES fatropay.users(id) ON DELETE CASCADE,
    secret_cipher TEXT NOT NULL, pending_until BIGINT, pending_session TEXT, last_step BIGINT
);
CREATE TABLE IF NOT EXISTS fatropay.transfer_schedule_reviews (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES fatropay.users(id) ON DELETE CASCADE,
    session_hash TEXT NOT NULL, expires_at BIGINT NOT NULL, details TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fatropay.email_alerts (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES fatropay.users(id) ON DELETE CASCADE,
    subject TEXT NOT NULL, message TEXT NOT NULL, next_at BIGINT NOT NULL,
    sent_at BIGINT, attempts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS email_alerts_pending ON fatropay.email_alerts(next_at) WHERE sent_at IS NULL;
ALTER TABLE fatropay.auth_totp ENABLE ROW LEVEL SECURITY;
ALTER TABLE fatropay.transfer_schedule_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE fatropay.email_alerts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.auth_totp, fatropay.transfer_schedule_reviews, fatropay.email_alerts FROM PUBLIC;
DO $$ DECLARE role_name TEXT; BEGIN
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
            EXECUTE format('REVOKE ALL ON fatropay.auth_totp, fatropay.transfer_schedule_reviews, fatropay.email_alerts FROM %I', role_name);
        END IF;
    END LOOP;
END $$;
