-- Additive migration: preserve existing accounts, keys, payments and signed transactions.
CREATE TABLE IF NOT EXISTS fatropay.withdrawal_quotes(
 id TEXT PRIMARY KEY,merchant_id TEXT NOT NULL,user_id TEXT NOT NULL,asset_id TEXT NOT NULL,
 network TEXT NOT NULL,asset_config TEXT NOT NULL,amount_units TEXT NOT NULL,source TEXT NOT NULL,
 destination TEXT NOT NULL,fee_units TEXT NOT NULL,rent_units TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fatropay.withdrawals(
 id TEXT PRIMARY KEY,quote_id TEXT NOT NULL UNIQUE,merchant_id TEXT NOT NULL,user_id TEXT NOT NULL,
 asset_id TEXT NOT NULL,network TEXT NOT NULL,currency TEXT NOT NULL,decimals BIGINT NOT NULL,
 amount_units TEXT NOT NULL,source TEXT NOT NULL,destination TEXT NOT NULL,fee_units TEXT NOT NULL,
 rent_units TEXT NOT NULL,status TEXT NOT NULL,raw_tx TEXT NOT NULL,tx_hash TEXT NOT NULL,meta TEXT NOT NULL,
 last_error TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,confirmed_at TEXT
);
CREATE INDEX IF NOT EXISTS withdrawal_owner ON fatropay.withdrawals(merchant_id,created_at);
CREATE UNIQUE INDEX IF NOT EXISTS withdrawal_account_active ON fatropay.withdrawals(merchant_id,network) WHERE status IN ('prepared','broadcast','review');
ALTER TABLE fatropay.withdrawal_quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE fatropay.withdrawals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON fatropay.withdrawal_quotes,fatropay.withdrawals FROM PUBLIC;
DO $$ DECLARE role_name text; BEGIN
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
   EXECUTE format('REVOKE ALL ON fatropay.withdrawal_quotes,fatropay.withdrawals FROM %I',role_name);
  END IF;
 END LOOP;
END $$;
INSERT INTO fatropay.app_meta VALUES('schema_version','2') ON CONFLICT(key) DO UPDATE SET value=excluded.value;
