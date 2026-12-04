import { savedPaymentFeeRate, saveSweptPlatformFee } from './payment-fees.js';
import { withDatabaseLease, assertDatabaseLease } from './workers.js';
import { Wallet, Transaction, formatEther, formatUnits, keccak256, parseEther } from 'ethers';
import { erc20 } from './assets.js';
import { randomUUID } from 'node:crypto';
import { assetNetwork } from './networks.js';
import { checkoutFunds } from './chain-utils.js';
import { hasQiePayoutReceipt, isNativeQie, payoutData, qiePayout, validateQiePayout } from './qie-payout.js';
const fail = (status, message) => Object.assign(Error(message), { status });
const TOKEN_GAS_BUDGET = 120000n;
export async function settlement({ db, keys, wallets, rpc, assetFor, confirmations, feeBps, bitcoin, services = { bitcoin }, alerts, payoutContract, now = Date.now }) {
    await db.initializeSqliteSchema(`CREATE TABLE IF NOT EXISTS gas_fundings (
    payment_id TEXT PRIMARY KEY, raw_tx TEXT NOT NULL, tx_hash TEXT NOT NULL, status TEXT NOT NULL
  )`);
    const locks = new Set();
    async function tokenBalance(r, asset, address, blockTag) {
        const result = await r.call({ to: asset.contract, data: erc20.encodeFunctionData('balanceOf', [address]), blockTag });
        return erc20.decodeFunctionResult('balanceOf', result)[0];
    }
    const tokenMetadata = new Map();
    const readTokenMetadata = db.prepare('SELECT value FROM app_meta WHERE key=?');
    const saveTokenMetadata = db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    async function verifyToken(asset, provider) {
        const key = 'checked-token:v1:' + asset.network + ':' + asset.contract.toLowerCase() + ':' + asset.decimals;
        let check = tokenMetadata.get(key);
        if (check?.until > now()) return check.result;
        check = {until:now() + 15 * 60_000};
        check.result = (async () => {
            const saved = Number((await readTokenMetadata.get(key))?.value);
            if (saved > now()) {
                check.until = saved;
                return;
            }
            const [code,result] = await Promise.all([
                provider.getCode(asset.contract),
                provider.call({ to:asset.contract, data:erc20.encodeFunctionData('decimals') }),
            ]);
            if (code === '0x') throw fail(503, `${asset.symbol} contract is not deployed on the configured network`);
            if (Number(erc20.decodeFunctionResult('decimals', result)[0]) !== asset.decimals)
                throw fail(503, `${asset.symbol} contract decimals do not match configuration`);
            await saveTokenMetadata.run(key,String(check.until));
        })().catch(error => {
            if (tokenMetadata.get(key) === check) tokenMetadata.delete(key);
            throw error;
        });
        tokenMetadata.set(key, check);
        return check.result;
    }

    async function balances(address, asset, { firstBlockOnly = false } = {}) {
        if (assetNetwork(asset).family !== 'evm')
            return services[asset.network].balances(address, asset);
        const r = await rpc(asset.network);
        const read = blockTag => asset.contract ? tokenBalance(r, asset, address, blockTag) : r.getBalance(address, blockTag);
        const metadata = asset.contract ? verifyToken(asset, r) : null;
        if (firstBlockOnly) {
            const [latest] = await Promise.all([read('latest'), metadata]);
            return {latest};
        }
        const [block] = await Promise.all([r.getBlockNumber(), metadata]);
        const [confirmed, latest] = await Promise.all([read(Math.max(0, block - confirmations + 1)), read('latest')]);
        return { confirmed, latest };
    }
    async function refresh(p, options) {
        const asset = assetFor(p), b = await balances(p.address, asset, options);
        const included = checkoutFunds(assetNetwork(asset), b);
        await db.transaction(async () => {
            const current = await db.prepare('SELECT status,received_at FROM payments WHERE id=?' +
                (db.dialect === 'postgres' ? ' FOR UPDATE' : '')).get(p.id);
            p.status = current.status;
            p.received_at = current.received_at;
            const managed = await db.prepare('SELECT 1 FROM app_meta WHERE key=?').get('admin_reconcile:' + p.id);
            if (managed || ['swept', 'sweeping', 'sweep_failed'].includes(p.status))
                return;

            const requested = BigInt(p.amount);
            const received = b.latest > included ? b.latest : included;
            if (!p.received_at && received >= requested)
                p.received_at = new Date(now()).toISOString();
            const status = included >= requested ? 'paid' : received > 0n ? 'confirming' : 'pending';
            await db.prepare('UPDATE payments SET received_amount=?,confirmed_received_amount=?,received_at=?,status=? WHERE id=?')
                .run(received.toString(), included.toString(), p.received_at, status, p.id);
            if (p.status !== 'paid' && status === 'paid')
                await alerts?.merchant(p.merchant_id, 'payment-confirmed:' + p.id,
                    'Incoming payment confirmed', formatUnits(included, asset.decimals) + ' ' + asset.symbol + ' on ' +
                    asset.network_name + ' was confirmed. Reference: ' + (p.reference || p.id) + '.');
            p.status = status;
        })();
        return { payment: p, ...b, checkoutConfirmed: included };
    }
    async function quote(p, { firstBlock = false } = {}) {
        const asset = assetFor(p);
        if (assetNetwork(asset).family !== 'evm') {
            await refresh(p);
            return services[asset.network].quote(p, { firstBlock });
        }
        const r = await rpc(asset.network), b = await refresh(p, {firstBlockOnly:firstBlock});
        const funded = firstBlock ? b.checkoutConfirmed : b.confirmed;
        if (funded < BigInt(p.amount))
            throw fail(409, 'Payment has insufficient confirmed funds');
        const gasPrice = (await r.getFeeData()).gasPrice;
        if (!gasPrice || gasPrice <= 0n)
            throw fail(503, 'RPC did not return gas price');
        const destination = (await wallets.get(p.merchant_id, assetFor(p).network)).address;
        const platformFee = funded * BigInt(await savedPaymentFeeRate(db,p.id,feeBps)) / 10000n;
        let value = funded - platformFee, gas = 21000n, data = '0x', to = destination;
        let gasBalance = funded;
        if (asset.contract) {
            to = asset.contract;
            data = erc20.encodeFunctionData('transfer', [destination, value]);
            gasBalance = await r.getBalance(p.address);
            // Estimate with funds present; otherwise expose the bounded sponsorship budget.
            gas = TOKEN_GAS_BUDGET;
            if (gasBalance >= TOKEN_GAS_BUDGET * gasPrice) {
                const returned = await r.call({ from: p.address, to, data });
                const result = returned === '0x' && asset.transfer_returns === 'optional' ? true : erc20.decodeFunctionResult('transfer', returned)[0];
                if (!result)
                    throw fail(409, 'Token transfer simulation returned false');
                gas = await r.estimateGas({ from: p.address, to, data, value: 0n }) * 120n / 100n;
                if (gas > TOKEN_GAS_BUDGET)
                    throw fail(409, 'Token transfer exceeds supported gas budget');
            }
        }
        else {
            if (payoutContract && isNativeQie(asset)) {
                await validateQiePayout(r, payoutContract, destination);
                to = payoutContract;
                data = payoutData('settlement:' + p.id, destination);
                const estimated = await r.estimateGas({ from:p.address, to, data, value:1n });
                gas = estimated * 120n / 100n;
                if (gas < 21000n || gas > TOKEN_GAS_BUDGET)
                    throw fail(409, 'QIE settlement exceeds the supported gas budget');
            }
            value -= gas * gasPrice;
        }
        if (value <= 0n)
            throw fail(409, 'Balance cannot cover fees');
        const networkFee = gas * gasPrice;
        return { asset, gas, gasPrice, networkFee, platformFee, value, destination, to, data,
            gasTopup: asset.contract && gasBalance < networkFee ? networkFee - gasBalance : 0n };
    }
    function sweepDestination(raw, asset) {
        const tx = Transaction.from(raw);
        if (asset.contract) return erc20.decodeFunctionData('transfer', tx.data)[0];
        if (isNativeQie(asset) && tx.data !== '0x') return qiePayout.decodeFunctionData('pay', tx.data).recipient;
        return tx.to;
    }
    function publicSweep(s, p) {
        const { raw_tx, ...out } = s;
        const tx = Transaction.from(raw_tx);
        const asset = assetFor(p);
        const contract = isNativeQie(asset) && tx.data !== '0x' ? tx.to : null;
        const destination = sweepDestination(raw_tx, asset);
        return { ...out, ...(contract ? { payout_contract:contract } : {}), currency: p.currency, network: p.network, network_fee_currency: assetNetwork(assetFor(p)).native_symbol, destination };
    }
    async function broadcast(r, raw, hash) {
        await assertDatabaseLease();
        try {
            await r.broadcastTransaction(raw);
        }
        catch (error) {
            // Some RPCs reject an already known transaction; only accept a verifiable hash.
            if (!r.getTransaction || !await r.getTransaction(hash))
                throw error;
        }
    }
    async function fundGas(p, q, r) {
        let funding = await db.prepare('SELECT * FROM gas_fundings WHERE payment_id=?').get(p.id);
        if (funding) {
            if (Transaction.from(funding.raw_tx).chainId !== BigInt(assetNetwork(q.asset).chain_id))
                throw fail(409, 'Saved funding belongs to a different chain; operator reconciliation required');
            const receipt = await r.getTransactionReceipt(funding.tx_hash);
            if (receipt?.status === 0)
                throw fail(409, 'Gas funding failed; operator reconciliation required');
            if (!receipt)
                await broadcast(r, funding.raw_tx, funding.tx_hash);
            throw fail(409, receipt ? 'Gas funding is insufficient at current fees; top up the payment address with its network gas coin' : 'Gas funding is pending; settlement will retry');
        }
        if (q.gasTopup > parseEther(assetNetwork(q.asset).max_topup))
            throw fail(409, 'Gas funding exceeds the network top-up limit; retry when fees are lower');
        const wallet = await wallets.signer(p.merchant_id, assetFor(p).network), required = q.gasTopup + 21000n * q.gasPrice;
        const available = await r.getBalance(wallet.address, 'pending');
        if (available < required)
            throw fail(409, `Add ${assetNetwork(q.asset).native_symbol} on ${assetNetwork(q.asset).name} to your account wallet for token settlement gas (requires ${formatEther(required)} ${assetNetwork(q.asset).native_symbol})`);
        // Reserve nonces even when an earlier broadcast timed out before the RPC saw it.
        let nonce = await r.getTransactionCount(wallet.address, 'pending');
        for (const prior of await db.prepare('SELECT f.raw_tx FROM gas_fundings f JOIN payments p ON p.id=f.payment_id WHERE p.merchant_id=? AND p.network=?').all(p.merchant_id, p.network)) {
            const tx = Transaction.from(prior.raw_tx);
            if (tx.from === wallet.address) nonce = Math.max(nonce, tx.nonce + 1);
        }
        for(const prior of await db.prepare('SELECT raw_tx FROM withdrawals WHERE merchant_id=? AND network=? AND source=?').all(p.merchant_id,p.network,wallet.address))nonce=Math.max(nonce,Transaction.from(prior.raw_tx).nonce+1);
        await assertDatabaseLease();
        const raw = await wallet.signTransaction({ to: p.address, value: q.gasTopup, gasPrice: q.gasPrice, gasLimit: 21000n,
            nonce, chainId: assetNetwork(q.asset).chain_id, type: 0 });
        const hash = keccak256(raw);
        await db.prepare('INSERT INTO gas_fundings VALUES(?,?,?,?)').run(p.id, raw, hash, 'prepared');
        await broadcast(r, raw, hash);
        await db.prepare("UPDATE gas_fundings SET status='broadcast' WHERE payment_id=?").run(p.id);
        throw fail(409, 'Gas funding sent from your account wallet; settlement will retry');
    }
    const sweep = (p, options) => withDatabaseLease(db, `account:${p.merchant_id}:${p.network}`, () => sweepLocked(p, options));
    async function sweepLocked(p, { firstBlock = false } = {}) {
        // Serialize funding nonces across all payments belonging to the same account.
        const lockKey = p.merchant_id + ':' + p.network;
        if (locks.has(lockKey))
            throw fail(409, 'Account settlement already processing');
        locks.add(lockKey);
        try {
            if(await db.prepare("SELECT 1 FROM app_meta WHERE key=?").get("admin_reconcile:"+p.id))throw fail(409,"Payment is managed by admin reconciliation. Use the admin sweep controls.");
            const saved = await db.prepare('SELECT * FROM sweeps WHERE payment_id=?').get(p.id);
            if (!saved && await db.prepare("SELECT 1 FROM withdrawals WHERE merchant_id=? AND network=? AND status IN ('prepared','broadcast','review')").get(p.merchant_id,p.network))
                throw fail(409,'A withdrawal is pending on this account network; settlement will resume after it is resolved');
            if (assetNetwork(assetFor(p)).family !== 'evm') {
                if (!saved) await refresh(p);
                return await services[p.network].sweep(p, { firstBlock });
            }
            const r = await rpc(assetFor(p).network);
            let s = saved;
            if (s) {
                const tx = Transaction.from(s.raw_tx);
                const asset = assetFor(p);
                if (tx.chainId !== BigInt(assetNetwork(asset).chain_id))
                    throw fail(409, 'Saved sweep belongs to a different chain; operator reconciliation required');
                const contract = isNativeQie(asset) && tx.data !== '0x' ? tx.to : null;
                const destination = sweepDestination(s.raw_tx, asset);
                if (!destination) throw fail(409, 'Saved sweep is missing a destination.');
                await wallets.owned(p.merchant_id, asset.network, destination);
                let payout;
                if (contract) {
                    const executionId = 'settlement:' + p.id;
                    if (tx.hash !== s.tx_hash || tx.from !== p.address || tx.value !== BigInt(s.amount_units) ||
                        tx.data !== payoutData(executionId, destination))
                        throw fail(409, 'Saved QIE settlement failed integrity checks');
                    payout = { quote_id:executionId, source:p.address, destination, amount_units:s.amount_units };
                }
                const receipt = await r.getTransactionReceipt(s.tx_hash);
                if (receipt && Number.isInteger(receipt.blockNumber) && await r.getBlockNumber() - receipt.blockNumber + 1 >= confirmations) {
                    let success = receipt.status === 1;
                    if (success && payout)
                        success = hasQiePayoutReceipt(receipt.logs, payout, contract);
                    if (success && assetFor(p).contract) {
                        const expectedDestination = destination.toLowerCase();
                        success = (receipt.logs || []).some(log => {
                            try {
                                if (log.address.toLowerCase() !== assetFor(p).contract.toLowerCase())
                                    return false;
                                const event = erc20.parseLog(log);
                                return event?.name === 'Transfer' && event.args.from.toLowerCase() === p.address.toLowerCase() &&
                                    event.args.to.toLowerCase() === expectedDestination &&
                                    event.args.value === BigInt(s.amount_units);
                            }
                            catch {
                                return false;
                            }
                        });
                    }
                    s.status = success ? 'confirmed' : 'failed';
                    await db.transaction(async () => {
                        await db.prepare('UPDATE sweeps SET status=? WHERE id=?').run(s.status, s.id);
                        await db.prepare('UPDATE payments SET status=?,settlement_error=NULL WHERE id=?').run(success ? 'swept' : 'sweep_failed', p.id);
                        await alerts?.merchant(p.merchant_id, 'settlement:' + p.id + ':' + success,
                            success ? 'Payment settlement complete' : 'Payment settlement failed',
                            'Payment reference: ' + (p.reference || p.id) + '. ' +
                                (success ? 'The settlement transfer was confirmed.' : 'Open the dashboard to review the settlement.'));
                    })();
                }
                else if (!receipt) {
                    await broadcast(r, s.raw_tx, s.tx_hash);
                    s.status = 'broadcast';
                    await db.prepare('UPDATE sweeps SET status=? WHERE id=?').run(s.status, s.id);
                    await db.prepare('UPDATE payments SET settlement_error=NULL WHERE id=?').run(p.id);
                }
                return { code: 200, body: publicSweep(s, p) };
            }
            const q = await quote(p, { firstBlock });
            if (q.gasTopup > 0n)
                await fundGas(p, q, r);
            const signer = new Wallet(keys.decrypt(p.key_cipher, `${p.merchant_id}:${p.id}`));
            await assertDatabaseLease();
            const raw = await signer.signTransaction({ to: q.to, data: q.data, value: q.asset.contract ? 0n : q.value,
                gasLimit: q.gas, gasPrice: q.gasPrice, nonce: await r.getTransactionCount(p.address, 'pending'), chainId: assetNetwork(q.asset).chain_id, type: 0 });
            s = { id: randomUUID(), payment_id: p.id, raw_tx: raw, tx_hash: keccak256(raw), status: 'prepared',
                amount: formatUnits(q.value, q.asset.decimals), fee: formatEther(q.networkFee), created_at: new Date().toISOString(), amount_units: q.value.toString() };
            await db.transaction(async () => {
                await db.prepare('INSERT INTO sweeps(id,payment_id,raw_tx,tx_hash,status,amount,fee,created_at,amount_units) VALUES(@id,@payment_id,@raw_tx,@tx_hash,@status,@amount,@fee,@created_at,@amount_units)').run(s);
                await saveSweptPlatformFee(db,p.id,q.platformFee);
                await db.prepare("UPDATE payments SET status='sweeping',settlement_error=NULL WHERE id=?").run(p.id);
            })();
            await broadcast(r, raw, s.tx_hash);
            await db.prepare("UPDATE sweeps SET status='broadcast' WHERE id=?").run(s.id);
            return { code: 202, body: publicSweep({ ...s, status: 'broadcast' }, p) };
        }
        catch (error) {
            await db.prepare('UPDATE payments SET settlement_error=? WHERE id=?').run(error.status ? error.message : 'Settlement RPC unavailable; retrying safely', p.id);
            throw error;
        }
        finally {
            locks.delete(lockKey);
        }
    }
    let running = false, cursor = 0, settlementCursor = 0;
    async function tick({ budgetMs = 45000, autoSweep = true } = {}) {
        if (running)
            return;
        running = true;
        try {
            const started = Date.now();
            // Check already-signed settlements before scanning historical deposits.
            if (db.dialect === 'postgres')
                settlementCursor = Number((await db.prepare("SELECT value FROM app_meta WHERE key='settlement_inflight_cursor'").get())?.value || 0);
            const pending = db.prepare(`SELECT p.rowid AS cursor,p.* FROM payments p JOIN sweeps s ON s.payment_id=p.id
                WHERE s.status IN ('prepared','broadcast') AND p.rowid>?
                AND NOT EXISTS (SELECT 1 FROM app_meta WHERE key='admin_reconcile:' || p.id)
                ORDER BY p.rowid LIMIT 15`);
            let inFlight = await pending.all(settlementCursor);
            if (!inFlight.length && settlementCursor) {
                settlementCursor = 0;
                inFlight = await pending.all(settlementCursor);
            }
            for (const payment of inFlight) {
                if (Date.now() - started >= budgetMs / 2) break;
                settlementCursor = payment.cursor;
                try { await sweep(payment); }
                catch { /* The saved settlement stays eligible for the next scan. */ }
            }
            if (db.dialect === 'postgres')
                await db.prepare("INSERT INTO app_meta VALUES('settlement_inflight_cursor',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(settlementCursor));
            if (db.dialect === 'postgres')
                cursor = Number((await db.prepare("SELECT value FROM app_meta WHERE key='settlement_cursor'").get())?.value || 0);
            const cutoff = new Date(now()).toISOString();
            const payments = await db.prepare(`SELECT rowid AS cursor,* FROM payments
                WHERE rowid>? AND status NOT IN ('swept','sweep_failed')
                AND (expires_at>? OR received_at IS NOT NULL OR status IN ('paid','sweeping'))
                AND NOT EXISTS (SELECT 1 FROM app_meta WHERE key='admin_reconcile:' || payments.id)
                AND NOT EXISTS (SELECT 1 FROM sweeps WHERE payment_id=payments.id AND status IN ('prepared','broadcast'))
                ORDER BY rowid LIMIT 25`).all(cursor,cutoff);
            if (!payments.length) {
                cursor = 0;
                if (db.dialect === 'postgres')
                    await db.prepare("INSERT INTO app_meta VALUES('settlement_cursor','0') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
                return;
            }
            for (const p of payments) {
                if (Date.now() - started >= budgetMs)
                    break;
                cursor = p.cursor;
                try {
                    const funding = p.status !== 'sweeping' ? await refresh(p, {firstBlockOnly:true}) : null;
                    if (autoSweep && p.status === 'paid' && funding?.checkoutConfirmed >= BigInt(p.amount))
                        await sweep(p, { firstBlock: true });
                }
                catch (error) {
                    await db.prepare('UPDATE payments SET settlement_error=? WHERE id=?').run(error.status ? error.message : 'Chain service unavailable; retrying safely', p.id);
                }
                if (db.dialect === 'postgres')
                    await db.prepare("INSERT INTO app_meta VALUES('settlement_cursor',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(cursor));
            }
        }
        finally {
            running = false;
        }
    }
    return { balances, refresh, quote, sweep, sweepDestination, tick };
}
