CREATE TABLE IF NOT EXISTS fatropay.invoices (
    token TEXT PRIMARY KEY, merchant_id TEXT NOT NULL REFERENCES fatropay.merchants(id) ON DELETE CASCADE,
    number INTEGER NOT NULL, client_id TEXT NOT NULL, issued_at TEXT NOT NULL,
    details TEXT NOT NULL, total_cents INTEGER NOT NULL, session_id TEXT,
    UNIQUE (merchant_id, number), UNIQUE (merchant_id, client_id)
);
ALTER TABLE fatropay.invoices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.invoices FROM PUBLIC;
DO $$ DECLARE role_name TEXT; BEGIN
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
            EXECUTE format('REVOKE ALL ON fatropay.invoices FROM %I', role_name);
        END IF;
    END LOOP;
END $$;
