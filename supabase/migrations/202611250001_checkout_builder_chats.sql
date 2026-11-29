CREATE TABLE IF NOT EXISTS fatropay.checkout_builder_chats (
    merchant_id TEXT NOT NULL REFERENCES fatropay.merchants(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (merchant_id, id)
);
CREATE INDEX IF NOT EXISTS checkout_builder_chats_recent ON fatropay.checkout_builder_chats (merchant_id, updated_at DESC);
ALTER TABLE fatropay.checkout_builder_chats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.checkout_builder_chats FROM PUBLIC;
DO $$
DECLARE role_name TEXT;
BEGIN
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
            EXECUTE format('REVOKE ALL ON fatropay.checkout_builder_chats FROM %I', role_name);
        END IF;
    END LOOP;
END
$$;
