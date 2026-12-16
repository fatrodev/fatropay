import {randomBytes,randomUUID} from 'node:crypto';
import {StrKey,Networks} from '@stellar/stellar-sdk';
import {parseUnits,formatUnits} from 'ethers';
import {paymentQrSvg} from './qr.js';
import {withDatabaseLease} from './workers.js';

const horizon = 'https://horizon-testnet.stellar.org';
const usdcIssuer = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const fail = (status,message) => Object.assign(Error(message),{status});
const unavailable = () => fail(503,'Stellar payment verification is temporarily unavailable.');
const interval = 5000;
const reconciliationWindow = 86400000;

function paymentUri(row) {
    const params = new URLSearchParams({destination:row.address,amount:formatUnits(row.amount_units,7),
        memo:row.memo,memo_type:'MEMO_TEXT',network_passphrase:Networks.TESTNET});
    if (row.currency === 'USDC') {
        params.set('asset_code','USDC');
        params.set('asset_issuer',usdcIssuer);
    }
    return 'web+stellar:pay?'+params;
}

export async function installStellarCheckout(app,{db,auth,config,webhooks,now,ttlMinutes}) {
    const address = config?.address;
    const currency = config?.currency || 'XLM';
    if (address && (!StrKey.isValidEd25519PublicKey(address) || !['XLM','USDC'].includes(currency)))
        throw Error('Configure a Stellar Testnet account and select XLM or USDC.');
    const view = row => ({
        id:row.id,reference:row.reference,amount:formatUnits(row.amount_units,7),currency:row.currency,
        network:'stellar-testnet',network_name:'Stellar Testnet',address:row.address,memo:row.memo,
        asset_issuer:row.currency==='USDC' ? usdcIssuer : null,payment_hash:row.payment_hash,
        created_at:row.created_at,expires_at:row.expires_at,paid_at:row.paid_at,
        status:row.paid_at ? 'paid' : now()>=Date.parse(row.expires_at) ? 'expired' : 'open',
        checkout_url:'/stellar-pay/'+row.token,invoice:paymentUri(row)
    });
    const route = '/api/v1/stellar-checkout';
    app.get(route,auth,async (req,res) => {
        const rows = address ? await db.prepare('SELECT * FROM stellar_invoices WHERE merchant_id=? ORDER BY created_at DESC LIMIT 100').all(req.merchant.id) : [];
        res.json({enabled:Boolean(address),currency,data:rows.map(view)});
    });
    if (!address) return;
    const fetcher = config.fetcher || fetch;
    await db.initializeSqliteSchema(`
        CREATE TABLE IF NOT EXISTS stellar_invoices(
          id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, idem TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
          reference TEXT NOT NULL, amount_units TEXT NOT NULL, currency TEXT NOT NULL, address TEXT NOT NULL,
          memo TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
          checked_at INTEGER NOT NULL DEFAULT 0, paid_at TEXT, payment_hash TEXT,
          UNIQUE(merchant_id,idem)
        );
        CREATE INDEX IF NOT EXISTS stellar_check_due ON stellar_invoices(paid_at,checked_at);
    `);
    const byId = id => db.prepare('SELECT * FROM stellar_invoices WHERE id=?').get(id);
    async function byToken(token) {
        if (!/^[a-f0-9]{48}$/.test(token)) throw fail(404,'Stellar checkout not found.');
        const row = await db.prepare('SELECT * FROM stellar_invoices WHERE token=?').get(token);
        if (!row) throw fail(404,'Stellar checkout not found.');
        return row;
    }
    async function match(row) {
        const start = Date.parse(row.created_at), end = Date.parse(row.expires_at);
        const url = new URL('/accounts/'+row.address+'/payments',horizon);
        url.search = new URLSearchParams({order:'desc',limit:'100',join:'transactions'});
        const deadline = AbortSignal.timeout(15000);
        for (let page=0;page<10;page++) {
            let records;
            try {
                const response = await fetcher(url,{redirect:'error',signal:AbortSignal.any([deadline,AbortSignal.timeout(5000)])});
                if (!response.ok) throw Error();
                records = (await response.json())._embedded.records;
                if (!Array.isArray(records)) throw Error();
            } catch { throw unavailable(); }
            for (const payment of records) {
                const tx = payment.transaction;
                const at = Date.parse(payment.created_at);
                if (at<start) return null;
                if (!Number.isFinite(at) || at>end || payment.type!=='payment' || payment.to!==row.address ||
                    payment.transaction_successful!==true || tx?.successful!==true ||
                    tx.memo_type!=='text' || tx.memo!==row.memo ||
                    tx.hash!==payment.transaction_hash || !/^[a-f0-9]{64}$/.test(tx.hash) ||
                    !/^\d{1,12}(\.\d{1,7})?$/.test(payment.amount || '') ||
                    parseUnits(payment.amount,7).toString()!==row.amount_units)
                    continue;
                const assetMatches = row.currency==='XLM' ? payment.asset_type==='native' :
                    payment.asset_type==='credit_alphanum4' && payment.asset_code==='USDC' && payment.asset_issuer===usdcIssuer;
                if (assetMatches) return {hash:tx.hash,paidAt:new Date(at).toISOString()};
            }
            if (records.length<100) return null;
            const cursor = records.at(-1).paging_token;
            if (!/^\d+$/.test(cursor || '') || url.searchParams.get('cursor')===cursor) throw unavailable();
            url.searchParams.set('cursor',cursor);
        }
        throw unavailable();
    }
    async function refresh(row) {
        if (row.paid_at || Number(row.checked_at)>now()-interval) return row;
        try {
            await withDatabaseLease(db,'stellar:check:'+row.id,async () => {
                const latest = await byId(row.id);
                if (latest.paid_at || Number(latest.checked_at)>now()-interval) return;
                await db.prepare('UPDATE stellar_invoices SET checked_at=? WHERE id=?').run(now(),row.id);
                const paid = await match(latest);
                if (!paid) return;
                await db.transaction(async () => {
                    const change = await db.prepare('UPDATE stellar_invoices SET paid_at=?,payment_hash=? WHERE id=? AND paid_at IS NULL')
                        .run(paid.paidAt,paid.hash,row.id);
                    if (change.changes) await webhooks.recordTestnetConfirmation(
                        {...latest,paid_at:paid.paidAt,payment_hash:paid.hash},
                        {currency:latest.currency,network:'stellar-testnet',decimals:7,address:latest.address});
                })();
            },{ttlMs:30000});
        } catch(error) {if (error.status!==409) throw error;}
        return byId(row.id);
    }
    app.post(route,auth,async (req,res) => {
        const {amount,reference} = req.body, idem = req.get('Idempotency-Key');
        if (typeof amount!=='string' || !/^\d{1,10}(\.\d{1,7})?$/.test(amount) ||
            typeof reference!=='string' || !reference.trim() || reference.length>120 || !idem || idem.length>128)
            throw fail(400,'Enter a valid Stellar amount, reference and idempotency key.');
        const units = parseUnits(amount,7).toString();
        if (units==='0') throw fail(400,'Amount must be greater than zero.');
        const merchant = req.merchant.id;
        const result = await db.serialized('stellar:create:'+merchant+':'+idem,async () => {
            const prior = await db.prepare('SELECT * FROM stellar_invoices WHERE merchant_id=? AND idem=?').get(merchant,idem);
            if (prior) {
                if (prior.reference!==reference.trim() || prior.amount_units!==units)
                    throw fail(409,'This idempotency key belongs to a different checkout.');
                return {row:prior,created:false};
            }
            const id = 'xlm_'+randomUUID(), stamp = now();
            await db.prepare('INSERT INTO stellar_invoices(id,merchant_id,idem,token,reference,amount_units,currency,address,memo,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
                .run(id,merchant,idem,randomBytes(24).toString('hex'),reference.trim(),units,currency,address,randomBytes(14).toString('hex'),
                    new Date(Math.floor(stamp/1000)*1000).toISOString(),new Date(stamp+ttlMinutes*60000).toISOString());
            return {row:await byId(id),created:true};
        });
        res.status(result.created?201:200).json(view(result.row));
    });
    app.get('/stellar-pay/:token',async (req,res) => {
        await byToken(req.params.token);
        res.set({'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'})
            .sendFile(new URL('../public/stellar-checkout.html',import.meta.url).pathname);
    });
    app.get('/api/stellar-pay/:token',async (req,res) => {
        const row = await refresh(await byToken(req.params.token));
        const merchant = await db.prepare('SELECT name FROM merchants WHERE id=?').get(row.merchant_id);
        res.json({...view(row),merchant:merchant?.name});
    });
    app.get('/api/stellar-pay/:token/qr.svg',async (req,res) => {
        res.type('image/svg+xml').send(paymentQrSvg(paymentUri(await byToken(req.params.token))));
    });
    return {async tick() {
        const rows = await db.prepare('SELECT * FROM stellar_invoices WHERE paid_at IS NULL AND expires_at>? AND checked_at<=? ORDER BY checked_at LIMIT 8')
            .all(new Date(now()-reconciliationWindow).toISOString(),now()-interval);
        for (let i=0;i<rows.length;i+=4) await Promise.allSettled(rows.slice(i,i+4).map(refresh));
    }};
}
