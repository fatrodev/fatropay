import { savedPaymentFeeRate, saveSweptPlatformFee } from './payment-fees.js';
import { assertDatabaseLease } from './workers.js';
import { randomUUID } from 'node:crypto';
import { formatUnits, parseUnits } from 'ethers';
const fail = (status, message) => Object.assign(Error(message), { status });
const MAX_MONEY = 21000000n * 100000000n;
const DUST = 294n; // Native P2WPKH at Bitcoin Core's default dust relay policy.
export function btcSats(value) {
    const text = typeof value === 'number' && Number.isFinite(value) ? value.toFixed(8) : value;
    if (typeof text !== 'string' || !/^\d+(\.\d{1,8})?$/.test(text))
        throw fail(503, 'Bitcoin RPC returned an invalid amount');
    const amount = parseUnits(text, 8);
    if (amount < 0n || amount > MAX_MONEY)
        throw fail(503, 'Bitcoin amount outside the monetary range');
    return amount;
}
export function bitcoinRpc({ url, user, password, fetcher = fetch } = {}) {
    if (!url)
        return null;
    const endpoint = new URL(url);
    if (!['http:', 'https:'].includes(endpoint.protocol) || !/^\/wallet\/[^/]+$/.test(endpoint.pathname) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
        throw Error('BTC_RPC_URL must point to a dedicated /wallet/NAME endpoint without inline credentials');
    if (!user || !password)
        throw Error('Set BTC_RPC_USER and BTC_RPC_PASSWORD for Bitcoin Core');
    let requestId = 0;
    return { call: async (method, params = []) => {
            try {
                const response = await fetcher(endpoint, { method: 'POST', signal: AbortSignal.timeout(15000),
                    headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64') },
                    body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }) });
                const body = await response.json();
                if (body.error)
                    throw Object.assign(fail(503, 'Bitcoin Core RPC operation failed; check node and wallet configuration'), { rpcCode: body.error.code });
                if (!response.ok || !Object.hasOwn(body, 'result'))
                    throw fail(503, 'Bitcoin Core RPC unavailable');
                return body.result;
            }
            catch (error) {
                if (error.status)
                    throw error;
                throw fail(503, 'Bitcoin Core RPC unavailable; check connection settings');
            }
        } };
}
export async function bitcoinService({ db, provider, confirmations, feeBps, asset }) {
    await db.initializeSqliteSchema(`CREATE TABLE IF NOT EXISTS bitcoin_wallets(merchant_id TEXT PRIMARY KEY,address TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS bitcoin_sweep_inputs(txid TEXT NOT NULL,vout INTEGER NOT NULL,payment_id TEXT NOT NULL,PRIMARY KEY(txid,vout));`);
    const pending = new Map();
    async function ready() {
        if (!provider)
            throw fail(503, 'Set BTC_RPC_URL, BTC_RPC_USER and BTC_RPC_PASSWORD to enable Bitcoin mainnet');
        const info = await provider.call('getblockchaininfo');
        if (info.chain !== 'main')
            throw fail(503, 'Bitcoin RPC must be on mainnet; test networks are refused');
        if (info.initialblockdownload)
            throw fail(503, 'Bitcoin node is still synchronizing');
        const wallet = await provider.call('getwalletinfo');
        if (!wallet.descriptors || !wallet.private_keys_enabled || wallet.scanning)
            throw fail(503, 'Bitcoin requires a loaded, synchronized descriptor wallet with private keys enabled');
        return provider;
    }
    async function ownedAddress(address) {
        const info = await provider.call('getaddressinfo', [address]);
        if (!address.startsWith('bc1q') || !info.ismine || !/^0014[0-9a-f]{40}$/.test(info.scriptPubKey || ''))
            throw fail(503, 'Bitcoin address must be a native SegWit address owned by the configured wallet');
        return address;
    }
    const storedWallet = async (merchantId) => await db.prepare('SELECT * FROM bitcoin_wallets WHERE merchant_id=?').get(merchantId);
    async function accountWallet(merchantId) {
        await ready();
        const existing = await storedWallet(merchantId);
        if (existing) {
            await ownedAddress(existing.address);
            return existing;
        }
        if (pending.has(merchantId))
            return pending.get(merchantId);
        const task = (async () => {
            const address = await ownedAddress(await provider.call('getnewaddress', ['fatropay-account-' + merchantId, 'bech32']));
            await db.prepare('INSERT INTO bitcoin_wallets VALUES(?,?,?) ON CONFLICT(merchant_id) DO NOTHING').run(merchantId, address, new Date().toISOString());
            return await storedWallet(merchantId);
        })();
        pending.set(merchantId, task);
        try {
            return await task;
        }
        finally {
            pending.delete(merchantId);
        }
    }
    async function paymentAddress(id) {
        await ready();
        return ownedAddress(await provider.call('getnewaddress', ['fatropay-payment-' + id, 'bech32']));
    }
    async function utxos(address) {
        await ready();
        await ownedAddress(address);
        const rows = await provider.call('listunspent', [0, 9999999, [address], true]);
        if (!Array.isArray(rows))
            throw fail(503, 'Bitcoin RPC returned invalid outputs');
        const seen = new Set();
        return rows.map(row => {
            const id = row.txid + ':' + row.vout;
            if (!/^[a-f0-9]{64}$/.test(row.txid) || !Number.isSafeInteger(row.vout) || row.vout < 0 || row.address !== address ||
                !Number.isSafeInteger(row.confirmations) || row.confirmations < 0 || seen.has(id))
                throw fail(503, 'Bitcoin RPC returned invalid outputs');
            seen.add(id);
            return { ...row, sats: btcSats(row.amount) };
        });
    }
    const walletInputEligible = (row,minimum) => row.confirmations >= minimum &&
        row.spendable !== false && row.solvable !== false && row.safe !== false &&
        (!(row.coinbase || row.generated) || row.confirmations >= 100);
    async function balances(address) {
        const rows = await utxos(address);
        return { latest: rows.reduce((sum, r) => sum + r.sats, 0n),
            confirmed: rows.filter(r => walletInputEligible(r,confirmations)).reduce((sum, r) => sum + r.sats, 0n),
            available: rows.filter(r => walletInputEligible(r,1)).reduce((sum,r)=>sum+r.sats,0n) };
    }
    async function confirmationDetails(address){
        const rows=await utxos(address),eligible=r=>r.confirmations>=confirmations&&r.spendable!==false&&r.solvable!==false&&r.safe!==false;
        return {address,required_confirmations:confirmations,balance:formatUnits(rows.reduce((sum,r)=>sum+r.sats,0n),8),confirmed_balance:formatUnits(rows.filter(eligible).reduce((sum,r)=>sum+r.sats,0n),8),outputs:rows.map(r=>({transaction_id:r.txid,vout:r.vout,amount:formatUnits(r.sats,8),confirmations:r.confirmations,eligible:eligible(r),reason:eligible(r)?'Confirmed':r.confirmations<confirmations?`Awaiting ${confirmations} confirmations`:'Bitcoin Core marked this output unsafe or unavailable to sign'}))};
    }
    async function quote(p, { firstBlock = false } = {}) {
        const minimum = firstBlock ? 1 : confirmations;
        const rows = (await utxos(p.address)).filter(row => walletInputEligible(row, minimum));
        if (rows.length > 100)
            throw fail(409, 'Bitcoin payment has too many inputs; operator consolidation required');
        const total = rows.reduce((sum, r) => sum + r.sats, 0n);
        if (total < BigInt(p.amount))
            throw fail(409, 'Payment has insufficient confirmed funds');
        const destination = (await accountWallet(p.merchant_id)).address;
        const estimate = await provider.call('estimatesmartfee', [Math.max(2, confirmations), 'CONSERVATIVE']);
        if (!estimate.feerate)
            throw fail(503, 'Bitcoin fee estimate unavailable; retry when the node has fee data');
        const satPerKvb = btcSats(estimate.feerate);
        if (satPerKvb <= 0n || satPerKvb > 1000000n)
            throw fail(409, 'Bitcoin fee estimate exceeds the 1000 sat/vB limit');
        const platformFee = total * BigInt(await savedPaymentFeeRate(db,p.id,feeBps)) / 10000n;
        if (platformFee > 0n && platformFee < DUST)
            throw fail(409, 'Bitcoin platform fee would create dust; use a larger payment');
        const outputs = platformFee > 0n ? 2 : 1;
        const virtualBytes = 11 + 69 * rows.length + 31 * outputs;
        const networkFee = (BigInt(virtualBytes) * satPerKvb + 999n) / 1000n;
        const value = total - platformFee - networkFee;
        if (networkFee > 1000000n || value < DUST)
            throw fail(409, 'Bitcoin payment cannot cover settlement fees and a non-dust output');
        return { asset, rows, total, platformFee, networkFee, value, destination, virtualBytes, satPerKvb, gasTopup: 0n };
    }
    async function knownTransaction(hash) {
        try {
            return await provider.call('gettransaction', [hash]);
        }
        catch (error) {
            if (error.rpcCode === -5)
                return null;
            throw error;
        }
    }
    async function broadcast(s) {
        await assertDatabaseLease();
        try {
            const hash = await provider.call('sendrawtransaction', [s.raw_tx]);
            if (hash !== s.tx_hash)
                throw fail(503, 'Bitcoin node returned an unexpected transaction ID');
        }
        catch (error) {
            if (!await knownTransaction(s.tx_hash))
                throw error;
        }
    }
    const publicSweep = (s, destination) => {
        const { raw_tx, ...out } = s;
        return { ...out, currency: 'BTC', network: 'bitcoin', destination, network_fee_currency: 'BTC' };
    };
    async function sweep(p, options) {
        await ready();
        const destination = (await accountWallet(p.merchant_id)).address;
        let s = await db.prepare('SELECT * FROM sweeps WHERE payment_id=?').get(p.id);
        if (s) {
            const receipt = await knownTransaction(s.tx_hash);
            if (receipt && (receipt.confirmations >= confirmations || receipt.confirmations < 0 || receipt.abandoned)) {
                const success = receipt.confirmations >= confirmations;
                s.status = success ? 'confirmed' : 'failed';
                await db.transaction(async () => {
                    await db.prepare('UPDATE sweeps SET status=? WHERE id=?').run(s.status, s.id);
                    await db.prepare('UPDATE payments SET status=?,settlement_error=NULL WHERE id=?').run(success ? 'swept' : 'sweep_failed', p.id);
                })();
            }
            else {
                if (!receipt || receipt.confirmations === 0)
                    await broadcast(s);
                s.status = 'broadcast';
                await db.prepare("UPDATE sweeps SET status='broadcast' WHERE id=?").run(s.id);
                await db.prepare('UPDATE payments SET settlement_error=NULL WHERE id=?').run(p.id);
            }
            return { code: 200, body: publicSweep(s, destination) };
        }
        const q = await quote(p, options);
        const inputs = q.rows.map(row => ({ txid: row.txid, vout: row.vout, sequence: 4294967294 }));
        const outputs = [{ [q.destination]: formatUnits(q.value, 8) }];
        if (q.platformFee > 0n)
            outputs.push({ [p.address]: formatUnits(q.platformFee, 8) });
        const unsigned = await provider.call('createrawtransaction', [inputs, outputs, 0, false]);
        await assertDatabaseLease();
        const signed = await provider.call('signrawtransactionwithwallet', [unsigned]);
        if (!signed.complete || !/^[a-f0-9]+$/.test(signed.hex || '') || signed.hex.length % 2)
            throw fail(503, 'Bitcoin wallet could not fully sign the sweep; check wallet unlock status');
        const decoded = await provider.call('decoderawtransaction', [signed.hex]);
        // Core signs only our explicit inputs; independently check every destination and satoshi.
        const expected = new Map(outputs.map(output => { const [address, value] = Object.entries(output)[0]; return [address, btcSats(value)]; }));
        if (!/^[a-f0-9]{64}$/.test(decoded.txid) || !Number.isSafeInteger(decoded.vsize) || decoded.vsize <= 0 ||
            BigInt(decoded.vsize) * q.satPerKvb > q.networkFee * 1000n ||
            decoded.vin?.length !== inputs.length || decoded.vout?.length !== outputs.length ||
            !decoded.vin.every((input, index) => input.txid === inputs[index].txid && input.vout === inputs[index].vout))
            throw fail(503, 'Bitcoin signed transaction failed input or fee verification');
        for (const output of decoded.vout) {
            const address = output.scriptPubKey?.address;
            if (!expected.has(address) || btcSats(output.value) !== expected.get(address))
                throw fail(503, 'Bitcoin signed transaction failed destination verification');
            expected.delete(address);
        }
        if (expected.size)
            throw fail(503, 'Bitcoin signed transaction is missing a destination');
        s = { id: randomUUID(), payment_id: p.id, raw_tx: signed.hex, tx_hash: decoded.txid, status: 'prepared',
            amount: formatUnits(q.value, 8), amount_units: q.value.toString(), fee: formatUnits(q.networkFee, 8), created_at: new Date().toISOString() };
        await db.transaction(async () => {
            for (const row of q.rows)
                await db.prepare('INSERT INTO bitcoin_sweep_inputs VALUES(?,?,?)').run(row.txid, row.vout, p.id);
            await db.prepare('INSERT INTO sweeps(id,payment_id,raw_tx,tx_hash,status,amount,fee,created_at,amount_units) VALUES(@id,@payment_id,@raw_tx,@tx_hash,@status,@amount,@fee,@created_at,@amount_units)').run(s);
            await saveSweptPlatformFee(db,p.id,q.platformFee);
            await db.prepare("UPDATE payments SET status='sweeping',settlement_error=NULL WHERE id=?").run(p.id);
        })();
        await broadcast(s);
        await db.prepare("UPDATE sweeps SET status='broadcast' WHERE id=?").run(s.id);
        return { code: 202, body: publicSweep({ ...s, status: 'broadcast' }, q.destination) };
    }
    async function validateWithdrawalDestination(destination) {
        await ready();
        const checked=await provider.call('validateaddress',[destination]);
        if(!checked.isvalid||!/^([13]|bc1)/i.test(destination)||!checked.scriptPubKey)throw fail(400,'Enter a valid Bitcoin mainnet destination');
        return checked.address||destination;
    }
    async function prepareWithdrawal({wallet,amount,destination,secret,sendAll=false,useLatest=false}) {
        const minimum=useLatest?1:confirmations;
        await ready();await ownedAddress(wallet.address);
        const target=await provider.call('validateaddress',[destination]);
        if(!target.isvalid||!target.scriptPubKey)throw fail(400,'Invalid Bitcoin destination');
        const rows=[];
        for(const row of (await utxos(wallet.address)).filter(r=>walletInputEligible(r,minimum))) {
            if(await db.prepare('SELECT 1 FROM bitcoin_sweep_inputs WHERE txid=? AND vout=?').get(row.txid,row.vout))continue;
            const actual=await provider.call('gettxout',[row.txid,row.vout,true]);
            if(!actual||actual.confirmations<minimum||actual.scriptPubKey?.hex!==row.scriptPubKey||btcSats(actual.value)!==row.sats||(actual.coinbase&&actual.confirmations<100))throw fail(409,'Bitcoin wallet outputs changed. Refresh the quote.');
            rows.push(row);
        }
        if(rows.length>100)throw fail(409,'Too many Bitcoin inputs. Operator consolidation is required');
        const total=rows.reduce((sum,r)=>sum+r.sats,0n),estimate=await provider.call('estimatesmartfee',[Math.max(2,confirmations),'CONSERVATIVE']);
        if(!estimate.feerate)throw fail(503,'Bitcoin network fee estimate is unavailable');
        const rate=btcSats(estimate.feerate);if(rate<=0n||rate>1000000n)throw fail(409,'Bitcoin fee rate exceeds the supported limit');
        const bytes=11+69*rows.length+9+target.scriptPubKey.length/2;
        if(sendAll)amount=total-(BigInt(bytes)*rate+999n)/1000n;
        if(amount<546n)throw fail(400,'Withdrawal is below the supported dust limit after network fees');
        let networkFee=(BigInt(bytes+31)*rate+999n)/1000n,change=total-amount-networkFee;
        if(change<294n){networkFee=total-amount;change=0n;}
        if(!rows.length||networkFee<(BigInt(bytes)*rate+999n)/1000n||networkFee>1000000n||total<amount+networkFee)throw fail(409,'Insufficient available BTC for this withdrawal and network fee');
        const meta={core:true,inputs:rows.map(r=>({txid:r.txid,vout:r.vout})),destination,amount:amount.toString()};
        if(!secret)return {amount,networkFee,rentReserve:0n,meta};
        const inputs=rows.map(r=>({txid:r.txid,vout:r.vout,sequence:4294967294})),outputs=[{[destination]:formatUnits(amount,8)}];
        if(change)outputs.push({[wallet.address]:formatUnits(change,8)});
        const unsigned=await provider.call('createrawtransaction',[inputs,outputs,0,false]);
        const signed=await provider.call('signrawtransactionwithwallet',[unsigned]);
        if(!signed.complete||!/^[a-f0-9]+$/.test(signed.hex||'')||signed.hex.length%2)throw fail(503,'Bitcoin Core could not sign this withdrawal');
        const tx=await provider.call('decoderawtransaction',[signed.hex]);
        if(!/^[a-f0-9]{64}$/.test(tx.txid)||!Number.isSafeInteger(tx.vsize)||tx.vsize<=0||BigInt(tx.vsize)*rate>networkFee*1000n||tx.vin?.length!==inputs.length||tx.vout?.length!==outputs.length||!tx.vin.every((v,i)=>v.txid===inputs[i].txid&&v.vout===inputs[i].vout))throw fail(503,'Bitcoin withdrawal input verification failed');
        const expected=new Map(outputs.map(o=>{const [address,value]=Object.entries(o)[0];return [address,btcSats(value)];}));
        for(const out of tx.vout){const address=out.scriptPubKey?.address;if(!expected.has(address)||btcSats(out.value)!==expected.get(address))throw fail(503,'Bitcoin withdrawal output verification failed');expected.delete(address);}
        if(expected.size)throw fail(503,'Bitcoin withdrawal is missing its destination');
        return {networkFee,rentReserve:0n,raw:signed.hex,hash:tx.txid,meta};
    }
    async function inspectWithdrawal(w) {
        await ready();const receipt=await knownTransaction(w.tx_hash);
        if(!receipt)return {state:'unknown'};
        const count=receipt.confirmations;
        if(count<0)return {state:'failed'};
        if(receipt.abandoned)return {state:'expired'};
        return {state:count>=confirmations?'success':'pending',
            ...(Number.isSafeInteger(count)&&count>0?{confirmation_progress:{count:Math.min(count,confirmations),required:confirmations}}:{})};
    }
    async function withdrawalState(w) { return (await inspectWithdrawal(w)).state; }
    return { accountWallet, storedWallet, paymentAddress, balances,confirmationDetails, quote, sweep,validateWithdrawalDestination,prepareWithdrawal,withdrawalState,inspectWithdrawal,withdrawalBroadcast:async w=>{await broadcast(w);return w.tx_hash;} };
}
