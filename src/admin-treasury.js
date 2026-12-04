import { savedPaymentFeeRate, savedSweptPlatformFee } from './payment-fees.js';
import {randomBytes} from 'node:crypto';
import {formatUnits,parseUnits} from 'ethers';
import {assetNetwork} from './networks.js';
import {withdrawalService} from './withdrawals.js';
import {withDatabaseLease} from './workers.js';
import {failure} from './chain-utils.js';

const owner = 'fatropay-admin-fees';
const adminUser = 'fatropay-admin';
const recordKey = id => 'admin_reconcile:' + id;
const terminal = new Set(['confirmed', 'failed', 'review']);

export async function adminTreasury({db,keys,assets,settlements,withdrawals,accountFor,withdrawalAdapter,walletView,feeBps,now}) {
    async function ensureOwner() {
        await db.prepare('INSERT INTO merchants(id,name,wallet,key_hash) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING')
            .run(owner, 'Fatropay fee treasury', null, randomBytes(32).toString('hex'));
    }
    async function record(id) {
        const row = await db.prepare('SELECT value FROM app_meta WHERE key=?').get(recordKey(id));
        return row ? JSON.parse(row.value) : null;
    }
    async function save(id, state) {
        state.updated_at = new Date(now()).toISOString();
        await db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
            .run(recordKey(id), JSON.stringify(state));
    }
    async function wallet() {
        await ensureOwner();
        return walletView(owner);
    }
    function assetFor(p) {
        const asset = assets.find(a => a.network === p.network && a.symbol === p.currency);
        if (!asset) throw failure(409, 'Payment asset is unavailable');
        return asset;
    }
    function paymentAccount(p) {
        return {
            merchant_id: owner,
            address: p.address,
            secret: async () => p.key_cipher === 'bitcoin-core' ? 'bitcoin-core' : keys.decrypt(p.key_cipher, `${p.merchant_id}:${p.id}`),
        };
    }
    async function transfersFor(p) {
        return withdrawalService({db,assets,now,account:async () => paymentAccount(p),adapter:withdrawalAdapter});
    }
    async function describe(p) {
        const asset = assetFor(p);
        const balances = await settlements.refresh(p);
        const saved = await record(p.id);
        const latest = balances.latest > balances.confirmed ? balances.latest : balances.confirmed;
        return {
            payment_id:p.id, address:p.address, reference:p.reference, merchant_id:p.merchant_id,
            asset_id:asset.id, currency:asset.symbol, network_name:asset.network_name,
            amount:formatUnits(p.amount,asset.decimals), received:formatUnits(latest,asset.decimals),
            confirmed:formatUnits(balances.confirmed,asset.decimals), expires_at:p.expires_at,
            funding_status:latest === 0n ? 'unpaid' : latest < BigInt(p.amount) ? 'underpaid' : latest > BigInt(p.amount) ? 'overpaid' : 'exact',
            expired:now() >= Date.parse(p.expires_at), reconciliation:saved,
        };
    }
    async function ensureGas(p,state,asset,amount,destination) {
        const round=state.rounds.at(-1),leg=round.stage,adapter=withdrawalAdapter(asset);
        if(!adapter.reconciliationGas)return true;
        round.gas_funding ||= {};
        let funding=round.gas_funding[leg];
        if(funding?.quote_id){
            const signed=await db.prepare('SELECT id FROM withdrawals WHERE quote_id=?').get(funding.quote_id);
            const quote=await db.prepare('SELECT expires_at FROM withdrawal_quotes WHERE id=?').get(funding.quote_id);
            if(!signed&&quote&&now()>=Date.parse(quote.expires_at)){
                // An expired, never-signed quote reserves no funds and can safely be replaced.
                delete round.gas_funding[leg];await save(p.id,state);funding=null;
            }else{
                const result=await withdrawals.submit(p.merchant_id,adminUser,funding.quote_id);
                funding.transfer=result;await save(p.id,state);
                if(!terminal.has(result.status)){round.status='pending_gas_'+leg;return false;}
                if(result.status!=='confirmed'){
                    round.status='needs_review';round.error=result.last_error||'Gas funding '+result.status+'. Review the saved transfer before retrying.';
                    return false;
                }
            }
        }
        const budget=await adapter.reconciliationGas({wallet:paymentAccount(p),asset,amount,destination,reserve:leg==='merchant'?BigInt(round.fee_units):0n});
        if(!asset.contract){round.native_fee_sponsored ||= {};round.native_fee_sponsored[leg]=budget.sponsored;}
        if(budget.shortfall<=0n)return true;
        if(funding?.transfer)throw failure(409,'Confirmed gas funding is insufficient at current fees. Review the saved funding before adding more gas.');
        const network=assetNetwork(asset),native=assets.find(a=>a.network===asset.network&&!a.contract&&a.symbol===network.native_symbol);
        if(!native)throw failure(409,'Enable the network native coin before funding reconciliation gas');
        if(budget.shortfall>parseUnits(network.max_topup,network.native_decimals))throw failure(409,'Gas funding exceeds the network top-up limit; retry when fees are lower');
        let quote;
        try{
            quote=await withdrawals.quote(p.merchant_id,adminUser,{asset_id:native.id,amount:formatUnits(budget.shortfall,native.decimals),destination:p.address});
        }catch(error){
            if(error.status===409&&/insufficient|balance|confirmed funds/i.test(error.message)){
                const payer=await accountFor(p.merchant_id,p.network);
                throw failure(409,`Add ${network.native_symbol} to the merchant gas wallet ${payer.address} on ${network.name} to fund this sweep and its funding transaction fee`);
            }
            throw error;
        }
        funding={quote_id:quote.id,amount:quote.amount,native_sponsored:budget.sponsored,created_at:new Date(now()).toISOString()};
        round.gas_funding[leg]=funding;
        await save(p.id,state); // Authorize and retain the pointer before any signing or broadcast.
        const result=await withdrawals.submit(p.merchant_id,adminUser,quote.id);
        funding.transfer=result;round.status='pending_gas_'+leg;
        await save(p.id,state);
        return false;
    }
    async function recordNativeRemainder(p,state,asset){
        if(asset.contract)return;
        const adapter=withdrawalAdapter(asset),round=state.rounds.at(-1);
        if(!adapter.reconciliationRemainder)return;
        const transfers=[];
        for(const transfer of [round.merchant_transfer,round.fee_transfer]){
            if(!transfer)continue;
            const row=await db.prepare('SELECT * FROM withdrawals WHERE id=?').get(transfer.id);
            if(!row||row.status!=='confirmed')throw failure(409,'Wait for confirmed transfers before recording unused gas');
            transfers.push(row);
        }
        if(round.opening_native_units===undefined){
            // Preserve legacy rounds; their receipts may not capture the opening balance.
            return;
        }
        const funded=Object.values(round.gas_funding||{}).reduce((sum,f)=>sum+parseUnits(f.amount,asset.decimals),0n);
        round.native_remainder_units=(await adapter.reconciliationRemainder({asset,opening:BigInt(round.opening_native_units),funded,transfers})).toString();
    }
    async function advance(p, state, asset, service) {
        const round = state.rounds.at(-1);
        const leg = round.stage;
        if (!['merchant','fee'].includes(leg)) return;
        if (round.quote_id) {
            const quote = await db.prepare('SELECT expires_at FROM withdrawal_quotes WHERE id=?').get(round.quote_id);
            const signed = await db.prepare('SELECT id FROM withdrawals WHERE quote_id=?').get(round.quote_id);
            if (!signed && quote && now() >= Date.parse(quote.expires_at)) {
                round.quote_id = null;
                await save(p.id,state);
                return advance(p,state,asset,service);
            }
            const result = await service.submit(owner, adminUser, round.quote_id);
            round[leg + '_transfer'] = result;
            if (!terminal.has(result.status)) {
                round.status = 'pending_' + leg;
                await save(p.id,state);
                return;
            }
            if (result.status !== 'confirmed') {
                round.status = 'needs_review';
                round.error = result.last_error || 'Transfer ' + result.status + '. Reconcile the saved transaction before retrying.';
                await save(p.id,state);
                return;
            }
            if(leg==='fee')await recordNativeRemainder(p,state,asset);
            round.quote_id = null;
            round.stage = leg === 'merchant' ? 'fee' : 'complete';
            round.status = round.stage === 'complete' ? 'complete' : 'ready_fee';
            await save(p.id,state);
            return;
        }
        if (leg === 'fee' && BigInt(round.fee_units) === 0n) {
            await recordNativeRemainder(p,state,asset);
            round.stage = 'complete'; round.status = 'complete';
            await save(p.id,state);
            return;
        }
        const source = paymentAccount(p);
        const destination = leg === 'merchant' ? (await accountFor(p.merchant_id,p.network)).address : (await accountFor(owner,p.network)).address;
        const nominal=leg==='merchant'?BigInt(round.received_units)-BigInt(round.fee_units):BigInt(round.fee_units);
        if(nominal<=0n)throw failure(409,'Received funds cannot cover the platform fee');
        if(!await ensureGas(p,state,asset,nominal,destination))return;
        const maximum = await withdrawalAdapter(asset).maximumWithdrawal({wallet:source,asset,destination});
        let amount;
        if (leg === 'merchant') {
            // Retain the platform fee at the source until the merchant transfer confirms.
            amount = BigInt(round.received_units) - BigInt(round.fee_units);
            if (!asset.contract && !round.native_fee_sponsored?.[leg]) {
                amount -= maximum.networkFee + (maximum.rentReserve || 0n);
                if (amount > 0n) {
                    const estimate = await withdrawalAdapter(asset).prepareWithdrawal({wallet:source,asset,amount,destination});
                    amount = BigInt(round.received_units) - BigInt(round.fee_units) - estimate.networkFee - (estimate.rentReserve || 0n);
                }
            }
        } else {
            // Cap collection at the recorded fee even if another customer deposit arrives.
            amount = BigInt(round.fee_units);
            if (!asset.contract && !round.native_fee_sponsored?.[leg]) {
                amount -= maximum.networkFee + (maximum.rentReserve || 0n);
                if (amount > 0n) {
                    const estimate = await withdrawalAdapter(asset).prepareWithdrawal({wallet:source,asset,amount,destination});
                    amount = BigInt(round.fee_units) - estimate.networkFee - (estimate.rentReserve || 0n);
                }
            }
            if (maximum.amount < amount) throw failure(409,'Fee balance is below the recorded collection amount. Review this address.');
        }
        if (amount <= 0n) throw failure(409, 'Received funds cannot cover the platform fee and network fee');
        const quote = await service.quote(owner,adminUser,{asset_id:asset.id,amount:formatUnits(amount,asset.decimals),destination});
        round.quote_id = quote.id;
        round.status = 'ready_' + leg;
        round.error = null;
        await save(p.id,state); // Save the authorization pointer before signing or broadcasting.
        await advance(p,state,asset,service);
    }
    async function reconcile(id) {
        await ensureOwner();
        const original = await db.prepare('SELECT * FROM payments WHERE id=?').get(id);
        if (!original) throw failure(404, 'Payment not found');
        const pending = await db.prepare('SELECT status FROM sweeps WHERE payment_id=?').get(id);
        if (pending && !['confirmed','failed'].includes(pending.status)) await settlements.sweep(original);
        // Keep one durable progress owner per payment. The withdrawal service locks
        // the shared merchant wallet separately when funding reserves its nonce.
        return withDatabaseLease(db,`admin-reconcile:${id}`,async () => {
            const context=await withDatabaseLease(db,`account:${original.merchant_id}:${original.network}`,async () => {
                let p = await db.prepare('SELECT * FROM payments WHERE id=?').get(id);
                let state = await record(id);
                const asset = assetFor(p);
                const rate = await savedPaymentFeeRate(db,p.id,feeBps);
                const existing = await db.prepare('SELECT * FROM sweeps WHERE payment_id=?').get(id);
                if (existing && existing.status !== 'confirmed') {
                    // A standard settlement owns this address until it has reached finality.
                    return {payment_id:id,status:existing.status === 'failed' ? 'needs_review' : 'pending_settlement',error:'Check the existing merchant settlement before collecting fees.'};
                }
                const balances = await settlements.refresh(p);
                p = await db.prepare('SELECT * FROM payments WHERE id=?').get(id);
                const service = await transfersFor(p);
                const carried=BigInt(!asset.contract&&state?.rounds.at(-1)?.stage==='complete'?state.rounds.at(-1).native_remainder_units||'0':'0');
                const incoming=balances.confirmed>carried?balances.confirmed-carried:0n;
                if (!state || state.rounds.at(-1)?.stage === 'complete') {
                    if (incoming <= 0n) return {payment_id:id,status:balances.latest > carried ? 'awaiting_confirmations' : 'empty',reconciliation:state};
                    const feeOnly = !state && existing?.status === 'confirmed';
                    if (feeOnly && p.confirmed_received_amount === null) throw failure(409,'Historical receipt amount is unavailable. Review the retained fee before collection.');
                    const received = feeOnly ? BigInt(p.confirmed_received_amount) : incoming;
                    const retainedFee = feeOnly ? await savedSweptPlatformFee(db,p.id) : undefined;
                    const fee = retainedFee ?? received * BigInt(rate) / 10000n;
                    state ||= {payment_id:id,rounds:[]};
                    state.rounds.push({stage:feeOnly ? 'fee' : 'merchant',status:'ready',received_units:received.toString(),fee_units:fee.toString(),currency:asset.symbol,created_at:new Date(now()).toISOString(),quote_id:null,...(!asset.contract?{opening_native_units:balances.confirmed.toString(),carried_native_units:carried.toString()}: {})});
                    await save(id,state);
                }
                const round = state.rounds.at(-1);
                if (round.stage === 'merchant' && !round.quote_id && !round.merchant_transfer && !round.gas_funding?.merchant && balances.confirmed > 0n) {
                    const received=balances.confirmed-BigInt(round.carried_native_units||'0');
                    if(received>0n){round.received_units = received.toString();round.fee_units = (received * BigInt(rate) / 10000n).toString();if(!asset.contract)round.opening_native_units=balances.confirmed.toString();}
                    await save(id,state);
                }
                return {p,state,asset,service};
            });
            if(context.status)return context;
            const {p,state,asset,service}=context,round=state.rounds.at(-1);
            if (round.status === 'needs_review') return {payment_id:id,status:round.status,reconciliation:state};
            try {
                // A call can finish the merchant leg and start fee collection, while every
                // uncertain submission remains bound to its durable quote and transaction.
                await advance(p,state,asset,service);
                if (round.stage === 'fee' && !round.quote_id) await advance(p,state,asset,service);
                if (round.status !== 'needs_review') {
                    round.error = null;
                    round.failure_reason = null;
                }
            } catch (error) {
                round.error = error.status ? error.message : 'Network service unavailable. Retry the same reconciliation.';
                round.failure_reason = /still processing|pending|awaiting/i.test(round.error) ? 'pending_transfer' : /fee|gas|dust|rent|SOL|TRX|ETH|balance/i.test(round.error) ? 'network_fee_or_balance' : 'network_unavailable';
                round.status = 'blocked_' + round.stage;
            }
            await save(id,state);
            await db.prepare('UPDATE payments SET settlement_error=? WHERE id=?').run(round.error || null,id);
            return {payment_id:id,status:round.status,reconciliation:state};
        });
    }
    async function scan({cursor=0,end_cursor, sweep=false}) {
        if (!Number.isSafeInteger(cursor) || cursor < 0 || (end_cursor !== undefined && (!Number.isSafeInteger(end_cursor) || end_cursor < cursor))) throw failure(400,'Invalid scan cursor');
        const end = end_cursor ?? (await db.prepare('SELECT MAX(rowid) AS cursor FROM payments').get()).cursor ?? 0;
        const cutoff = new Date(now() - 24 * 60 * 60 * 1000).toISOString();
        // An interrupted first pass resumes with any older addresses it did not check.
        const rows = sweep
            ? await db.prepare(`SELECT rowid AS cursor,* FROM payments WHERE rowid>? AND rowid<=?
                AND (expires_at>=? OR NOT EXISTS (
                    SELECT 1 FROM app_meta WHERE key='admin_bulk_sweep_checked:' || payments.id
                )) ORDER BY rowid LIMIT 5`).all(cursor,end,cutoff)
            : await db.prepare('SELECT rowid AS cursor,* FROM payments WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 5').all(cursor,end);
        const results = []; const started = Date.now(); let next = cursor;
        for (const p of rows) {
            if (Date.now()-started > 25000) break;
            try {
                const item = await describe(p);
                if (sweep) {
                    item.result = await reconcile(p.id);
                    await db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING')
                        .run('admin_bulk_sweep_checked:' + p.id, new Date(now()).toISOString());
                }
                results.push(item);
            } catch (error) {
                results.push({payment_id:p.id,address:p.address,status:'failed',error:error.status ? error.message : 'Network service unavailable'});
            }
            next = p.cursor;
        }
        return {data:results,next_cursor:next,end_cursor:end,complete:!rows.length || next >= end};
    }
    async function tick({budgetMs=10000}={}) {
        const started = Date.now();
        let cursor = Number((await db.prepare('SELECT value FROM app_meta WHERE key=?').get('admin_reconcile_cursor'))?.value || 0);
        const rows = await db.prepare("SELECT rowid AS cursor,* FROM payments WHERE rowid>? AND EXISTS (SELECT 1 FROM app_meta WHERE key='admin_reconcile:' || payments.id) ORDER BY rowid LIMIT 5").all(cursor);
        if (!rows.length) cursor = 0;
        for (const p of rows) {
            if (Date.now()-started >= budgetMs) break;
            cursor = p.cursor;
            const state = await record(p.id);
            const round = state?.rounds.at(-1);
            if (round && round.stage !== 'complete' && round.status !== 'needs_review') {
                try { await reconcile(p.id); } catch { /* Keep the saved transaction for the next scheduler run. */ }
            }
        }
        await db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('admin_reconcile_cursor',String(cursor));
    }
    return {wallet,scan,reconcile,tick,
        quote:async body => {await ensureOwner();return withdrawals.quote(owner,adminUser,body);},
        withdraw:async id => {await ensureOwner();return withdrawals.submit(owner,adminUser,id);},
        history:() => withdrawals.list(owner),
        refresh:id => withdrawals.refresh(owner,id),
    };
}

export function installAdminTreasuryRoutes(app,{admin,treasury}) {
    app.use('/api/admin', (req,res,next) => {res.set('Cache-Control','private, no-store');next();});
    app.get('/api/admin/wallet',admin,async(req,res)=>res.json(await treasury.wallet()));
    app.post('/api/admin/reconcile/scan',admin,async(req,res)=>{
        if (req.body.sweep !== undefined && typeof req.body.sweep !== 'boolean') throw failure(400,'sweep must be a boolean');
        res.json(await treasury.scan(req.body));
    });
    app.post('/api/admin/payments/:id/reconcile',admin,async(req,res)=>res.json(await treasury.reconcile(req.params.id)));
    app.post('/api/admin/withdrawals/quote',admin,async(req,res)=>res.status(201).json(await treasury.quote(req.body)));
    app.post('/api/admin/withdrawals',admin,async(req,res)=>res.status(202).json(await treasury.withdraw(req.body.quote_id)));
    app.get('/api/admin/withdrawals',admin,async(req,res)=>res.json({data:await treasury.history()}));
    app.post('/api/admin/withdrawals/:id/refresh',admin,async(req,res)=>res.json(await treasury.refresh(req.params.id)));
}
