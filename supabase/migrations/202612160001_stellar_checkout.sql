CREATE TABLE IF NOT EXISTS fatropay.stellar_invoices (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL REFERENCES fatropay.merchants(id) ON DELETE CASCADE,
    idem TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    reference TEXT NOT NULL,
    amount_units TEXT NOT NULL,
    currency TEXT NOT NULL,
    address TEXT NOT NULL,
    memo TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    checked_at BIGINT NOT NULL DEFAULT 0,
    paid_at TEXT,
    payment_hash TEXT,
    UNIQUE (merchant_id, idem)
);
CREATE INDEX IF NOT EXISTS stellar_check_due ON fatropay.stellar_invoices(paid_at, checked_at);
ALTER TABLE fatropay.stellar_invoices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.stellar_invoices FROM PUBLIC;
