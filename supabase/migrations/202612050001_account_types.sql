CREATE TABLE IF NOT EXISTS fatropay.account_types (
    user_id TEXT PRIMARY KEY REFERENCES fatropay.users(id) ON DELETE CASCADE,
    account_type TEXT NOT NULL CHECK (account_type IN ('personal', 'business'))
);
ALTER TABLE fatropay.account_types ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.account_types FROM PUBLIC;
