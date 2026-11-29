CREATE TABLE IF NOT EXISTS fatropay.checkout_builder_sites (
    merchant_id TEXT PRIMARY KEY REFERENCES fatropay.merchants(id) ON DELETE CASCADE,
    public_id TEXT NOT NULL UNIQUE,
    origin TEXT NOT NULL,
    challenge TEXT NOT NULL,
    verified_at TEXT,
    settings TEXT
);
ALTER TABLE fatropay.checkout_builder_sites ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.checkout_builder_sites FROM PUBLIC;
DO $$
DECLARE role_name TEXT;
BEGIN
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
            EXECUTE format('REVOKE ALL ON fatropay.checkout_builder_sites FROM %I', role_name);
        END IF;
    END LOOP;
END
$$;
