CREATE TABLE IF NOT EXISTS fatropay.transaction_pins (
    user_id TEXT PRIMARY KEY REFERENCES fatropay.users(id) ON DELETE CASCADE,
    pin_hash TEXT NOT NULL, salt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fatropay.session_activity (
    token_hash TEXT PRIMARY KEY REFERENCES fatropay.sessions(token_hash) ON DELETE CASCADE,
    active_at BIGINT NOT NULL
);
ALTER TABLE fatropay.transaction_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE fatropay.session_activity ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.transaction_pins, fatropay.session_activity FROM PUBLIC;
