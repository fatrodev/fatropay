CREATE TABLE IF NOT EXISTS fatropay.fiber_fulfillments (
    invoice_id TEXT PRIMARY KEY REFERENCES fatropay.fiber_invoices(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    quantity INTEGER,
    filename TEXT,
    file_hash TEXT,
    ciphertext TEXT,
    nonce TEXT,
    tag TEXT
);
ALTER TABLE fatropay.fiber_fulfillments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.fiber_fulfillments FROM PUBLIC;
