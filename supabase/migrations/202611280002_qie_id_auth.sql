CREATE TABLE IF NOT EXISTS fatropay.qie_id_accounts (
    name TEXT PRIMARY KEY, address TEXT NOT NULL,
    user_id TEXT NOT NULL UNIQUE REFERENCES fatropay.users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS fatropay.qie_id_challenges (
    nonce TEXT PRIMARY KEY, name TEXT NOT NULL, purpose TEXT NOT NULL, message TEXT NOT NULL, expires_at BIGINT NOT NULL
);
ALTER TABLE fatropay.qie_id_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE fatropay.qie_id_challenges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.qie_id_accounts, fatropay.qie_id_challenges FROM PUBLIC;
