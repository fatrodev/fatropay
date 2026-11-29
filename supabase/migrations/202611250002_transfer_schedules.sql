CREATE TABLE IF NOT EXISTS fatropay.transfer_schedules (
    id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL REFERENCES fatropay.merchants(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL, terms TEXT NOT NULL, label TEXT NOT NULL, starts_at TEXT NOT NULL,
    cadence TEXT NOT NULL, next_at TEXT, created_at TEXT NOT NULL, cancelled_at TEXT
);
CREATE INDEX IF NOT EXISTS transfer_schedules_due ON fatropay.transfer_schedules (next_at);
CREATE INDEX IF NOT EXISTS transfer_schedules_owner ON fatropay.transfer_schedules (merchant_id, created_at);
CREATE TABLE IF NOT EXISTS fatropay.transfer_schedule_runs (
    schedule_id TEXT NOT NULL REFERENCES fatropay.transfer_schedules(id) ON DELETE CASCADE,
    due_at TEXT NOT NULL, withdrawal_id TEXT, error TEXT,
    PRIMARY KEY (schedule_id, due_at)
);
ALTER TABLE fatropay.transfer_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE fatropay.transfer_schedule_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.transfer_schedules, fatropay.transfer_schedule_runs FROM PUBLIC;
DO $$ DECLARE role_name TEXT; BEGIN
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
            EXECUTE format('REVOKE ALL ON fatropay.transfer_schedules, fatropay.transfer_schedule_runs FROM %I', role_name);
        END IF;
    END LOOP;
END $$;
