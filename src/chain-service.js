import { savedPaymentFeeRate, saveSweptPlatformFee } from './payment-fees.js';
import { assertDatabaseLease } from './workers.js';
import { randomUUID } from 'node:crypto';
import { formatUnits } from 'ethers';
import { checkoutFunds, failure } from './chain-utils.js';
export async function chainService({ network, db, keys, driver, assetFor, feeBps }) {
    await db.initializeSqliteSchema(`CREATE TABLE IF NOT EXISTS chain_wallets(merchant_id TEXT NOT NULL,network TEXT NOT NULL,address TEXT NOT NULL UNIQUE,key_cipher TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(merchant_id,network));
  CREATE TABLE IF NOT EXISTS chain_operations(payment_id TEXT NOT NULL,stage TEXT NOT NULL,network TEXT NOT NULL,raw TEXT NOT NULL,hash TEXT NOT NULL,meta TEXT NOT NULL,PRIMARY KEY(payment_id,stage));
  CREATE TABLE IF NOT EXISTS chain_sweep_meta(payment_id TEXT PRIMARY KEY,meta TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS chain_utxo_inputs(network TEXT NOT NULL,txid TEXT NOT NULL,vout INTEGER NOT NULL,payment_id TEXT NOT NULL,PRIMARY KEY(network,txid,vout));`);
    const pending = new Map();
    const storedWallet = async (merchantId) => await db.prepare('SELECT * FROM chain_wallets WHERE merchant_id=? AND network=?').get(merchantId, network.id);
    async function accountWallet(merchantId) {
        const prior = await storedWallet(merchantId);
        if (prior)
            return prior;
        if (network.id === 'bitcoin' && await db.prepare("SELECT 1 FROM sqlite_master WHERE name='bitcoin_wallets'").get() && await db.prepare('SELECT 1 FROM bitcoin_wallets WHERE merchant_id=?').get(merchantId))
            throw failure(409, 'This account has a Bitcoin Core wallet. Keep the Core backend until its keys and funds are migrated by the operator.');
        if (pending.has(merchantId))
            return pending.get(merchantId);
        const task = (async () => { const identity = await driver.identity(); await db.prepare('INSERT INTO chain_wallets VALUES(?,?,?,?,?) ON CONFLICT(merchant_id,network) DO NOTHING').run(merchantId, network.id, identity.address, keys.encrypt(identity.secret, `chain-account:${merchantId}:${network.id}`), new Date().toISOString()); return await storedWallet(merchantId); })();
        pending.set(merchantId, task);
        try {
            return await task;
        }
        finally {
            pending.delete(merchantId);
        }
    }
    const accountSecret = wallet => keys.decrypt(wallet.key_cipher, `chain-account:${wallet.merchant_id}:${network.id}`);
    async function paymentIdentity(merchantId, id) { await accountWallet(merchantId); const identity = await driver.identity(); return { address: identity.address, cipher: keys.encrypt(identity.secret, `${merchantId}:${id}`) }; }
    let readHealth;
    async function balances(address, asset) {
        if (!readHealth || readHealth.until <= Date.now()) {
            const check = {until:Date.now() + 60_000};
            check.result = Promise.resolve().then(() => driver.ready()).catch(error => {
                if (readHealth === check) readHealth = undefined;
                throw error;
            });
            readHealth = check;
        }
        await readHealth.result;
        return driver.balances(address, asset);
    }
    async function quote(p, { firstBlock = false } = {}) {
        const asset = assetFor(p);
        await driver.ready();
        const b = await driver.balances(p.address, asset);
        const funded = firstBlock ? checkoutFunds(network, b) : b.confirmed;
        if (funded < BigInt(p.amount))
            throw failure(409, 'Payment has insufficient confirmed funds');
        const account = await accountWallet(p.merchant_id);
        const rate = await savedPaymentFeeRate(db,p.id,feeBps);
        const platformFee = funded * BigInt(rate) / 10000n;
        const prepared = await driver.prepare({ p: { ...p, fee_bps: rate }, asset, b, destination: account.address, platformFee,
            secret: keys.decrypt(p.key_cipher, `${p.merchant_id}:${p.id}`), payerSecret: accountSecret(account) });
        return { asset, platformFee, gasTopup: 0n, ...prepared, destination: account.address };
    }
    async function broadcast(op) {
        await assertDatabaseLease();
        const state = await driver.status(op.hash, op.meta);
        if (state === 'success' || state === 'pending')
            return state;
        if (state === 'failed')
            throw failure(409, 'Chain transaction failed; operator reconciliation required');
        if (state === 'expired')
            throw failure(409, 'Signed transaction expired without a verifiable receipt; operator reconciliation required');
        const returned = await driver.broadcast(op.raw, op.meta);
        if (returned !== op.hash)
            throw failure(503, 'Chain returned an unexpected transaction identifier');
        return 'pending';
    }
    async function sweep(p, options) {
        await driver.ready();
        let s = await db.prepare('SELECT * FROM sweeps WHERE payment_id=?').get(p.id);
        const destination = (await accountWallet(p.merchant_id)).address;
        const publicResult = record => { const { raw_tx, ...out } = record; return { ...out, currency: p.currency, network: network.id, destination, network_fee_currency: network.native_symbol }; };
        if (s) {
            const meta = JSON.parse((await db.prepare('SELECT meta FROM chain_sweep_meta WHERE payment_id=?').get(p.id))?.meta || '{}');
            let state = await driver.status(s.tx_hash, meta);
            if (state === 'failed') {
                await db.transaction(async () => { await db.prepare("UPDATE sweeps SET status='failed' WHERE id=?").run(s.id); await db.prepare("UPDATE payments SET status='sweep_failed' WHERE id=?").run(p.id); })();
                return { code: 200, body: publicResult({ ...s, status: 'failed' }) };
            }
            if (state !== 'success')
                state = await broadcast({ hash: s.tx_hash, raw: s.raw_tx, meta });
            if (state === 'success') {
                await db.transaction(async () => { await db.prepare("UPDATE sweeps SET status='confirmed' WHERE id=?").run(s.id); await db.prepare("UPDATE payments SET status='swept',settlement_error=NULL WHERE id=?").run(p.id); })();
                s.status = 'confirmed';
            }
            else {
                await db.prepare("UPDATE sweeps SET status='broadcast' WHERE id=?").run(s.id);
                s.status = 'broadcast';
            }
            return { code: 200, body: publicResult(s) };
        }
        // Never create a second funding transaction for a stage, even after timeouts/restarts.
        for (const op of await db.prepare('SELECT * FROM chain_operations WHERE payment_id=?').all(p.id)) {
            const state = await broadcast({ ...op, meta: JSON.parse(op.meta) });
            if (state !== 'success')
                throw failure(409, 'Network fee funding is awaiting confirmation; settlement will retry');
        }
        const q = await quote(p, options);
        await assertDatabaseLease();
        if (q.funding) {
            const f = q.funding;
            if (await db.prepare('SELECT 1 FROM chain_operations WHERE payment_id=? AND stage=?').get(p.id, f.stage))
                throw failure(409, 'Fee funding is still insufficient; operator reconciliation required');
            await assertDatabaseLease();
            await db.prepare('INSERT INTO chain_operations VALUES(?,?,?,?,?,?)').run(p.id, f.stage, network.id, f.raw, f.hash, JSON.stringify(f.meta || {}));
            await broadcast(f);
            throw failure(409, 'Network fee funding sent from the account wallet; settlement will retry');
        }
        if (!q.raw || !q.hash || q.value <= 0n)
            throw failure(503, 'Chain did not prepare a valid settlement');
        s = { id: randomUUID(), payment_id: p.id, raw_tx: q.raw, tx_hash: q.hash, status: 'prepared', amount: formatUnits(q.value, q.asset.decimals), amount_units: q.value.toString(), fee: formatUnits(q.networkFee, network.native_decimals), created_at: new Date().toISOString() };
        await db.transaction(async () => {
            for (const input of q.meta?.inputs || [])
                await db.prepare('INSERT INTO chain_utxo_inputs VALUES(?,?,?,?)').run(network.id, input.txid, input.vout, p.id);
            await db.prepare('INSERT INTO sweeps(id,payment_id,raw_tx,tx_hash,status,amount,fee,created_at,amount_units) VALUES(@id,@payment_id,@raw_tx,@tx_hash,@status,@amount,@fee,@created_at,@amount_units)').run(s);
            await saveSweptPlatformFee(db,p.id,q.platformFee);
            await db.prepare('INSERT INTO chain_sweep_meta VALUES(?,?)').run(p.id, JSON.stringify(q.meta || {}));
            await db.prepare("UPDATE payments SET status='sweeping',settlement_error=NULL WHERE id=?").run(p.id);
        })();
        await broadcast({ hash: q.hash, raw: q.raw, meta: q.meta || {} });
        await db.prepare("UPDATE sweeps SET status='broadcast' WHERE id=?").run(s.id);
        return { code: 202, body: publicResult({ ...s, status: 'broadcast' }) };
    }
    return { accountWallet, storedWallet, paymentIdentity, balances, quote, sweep };
}
