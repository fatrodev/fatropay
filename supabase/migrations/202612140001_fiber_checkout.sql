CREATE TABLE IF NOT EXISTS fatropay.fiber_invoices (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL REFERENCES fatropay.merchants(id) ON DELETE CASCADE,
    idem TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    reference TEXT NOT NULL,
    amount_units TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    checked_at BIGINT NOT NULL DEFAULT 0,
    invoice TEXT,
    payment_hash TEXT UNIQUE,
    paid_at TEXT,
    UNIQUE (merchant_id, idem)
);
CREATE INDEX IF NOT EXISTS fiber_check_due ON fatropay.fiber_invoices(status, checked_at);
ALTER TABLE fatropay.fiber_invoices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.fiber_invoices FROM PUBLIC;
