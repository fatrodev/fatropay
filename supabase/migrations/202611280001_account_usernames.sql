CREATE TABLE IF NOT EXISTS fatropay.account_usernames (
    user_id TEXT PRIMARY KEY REFERENCES fatropay.users(id) ON DELETE CASCADE,
    username TEXT NOT NULL UNIQUE
);
ALTER TABLE fatropay.account_usernames ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.account_usernames FROM PUBLIC;
